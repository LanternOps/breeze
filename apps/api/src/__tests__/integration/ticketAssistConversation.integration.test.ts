// #13240 W07 (plan Task 32): the technician opens the assistant conversation
// behind an Assist request, read through the real ticket routes with real
// tokens under forced RLS.
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { withDbAccessContext } from '../../db';
import { aiMessages, assistRequests, devices } from '../../db/schema';
import { ticketsRoutes } from '../../routes/tickets';
import { requestSentAtUtc, writtenAtOrBefore } from '../../routes/tickets/assistConversation';
import { replyToAssistRequest } from '../../services/assistRequests/reply';
import { mergeTickets } from '../../services/ticketMerge';
import { changeTicketStatus, type TicketActor } from '../../services/ticketService';
import { createAccessToken } from '../../services/jwt';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import {
  assignUserToOrganization, createDevice, createOrganization, createRole, createSite, createUser,
  grantRolePermissions, setupTestEnvironment,
} from './db-utils';

const app = new Hono();
app.route('/tickets', ticketsRoutes);

async function get(token: string, path: string) {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, cache: res.headers.get('Cache-Control'), body: await res.json() as any };
}

async function world() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const partnerId = env.partner.id;
  const orgA = env.organization.id;
  const siteA = env.site.id;
  const siteA2 = (await createSite({ orgId: orgA })).id;
  const orgB = (await createOrganization({ partnerId })).id;
  const siteB = (await createSite({ orgId: orgB })).id;
  const devA1 = (await createDevice({ orgId: orgA, siteId: siteA, hostname: 'HOST-A1' })).id;
  const devA2 = (await createDevice({ orgId: orgA, siteId: siteA2, hostname: 'HOST-A2' })).id;
  const devB1 = (await createDevice({ orgId: orgB, siteId: siteB, hostname: 'HOST-B1' })).id;

  async function orgUser(orgId: string, siteIds: string[] | null) {
    const user = await createUser({ partnerId, orgId, email: `w07-${randomUUID()}@example.test` });
    const role = await createRole({ scope: 'organization', orgId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToOrganization(user.id, orgId, role.id);
    if (siteIds) {
      await getTestDb().execute(sql`
        UPDATE organization_users SET site_ids = ${sql.raw(`ARRAY[${siteIds.map((s) => `'${s}'::uuid`).join(',')}]`)}
        WHERE user_id = ${user.id}`);
    }
    return createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization',
      mfa: false, aep: 1, mep: 1, sid: randomUUID(),
    });
  }

  async function aiSession(orgId: string, deviceId: string | null) {
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO ai_sessions (org_id, device_id, model) VALUES (${orgId}, ${deviceId}, 'test-model') RETURNING id`);
    return row!.id;
  }

  async function message(sessionId: string, over: {
    role: string; content?: string | null; blocks?: unknown; toolName?: string; toolUseId?: string; at: string;
  }) {
    await getTestDb().execute(sql`
      INSERT INTO ai_messages (session_id, role, content, content_blocks, tool_name, tool_use_id, created_at)
      VALUES (${sessionId}, ${over.role}, ${over.content ?? null},
        ${over.blocks === undefined ? null : JSON.stringify(over.blocks)}::jsonb,
        ${over.toolName ?? null}, ${over.toolUseId ?? null}, ${over.at}::timestamp)`);
  }

  /**
   * A ticket with an Assist request from `originDeviceId`, linked to `sessionId`.
   * The request is sent at `sentAt` (default: after every fixture message).
   */
  async function assistTicket(
    orgId: string, deviceId: string | null, originDeviceId: string, sessionId: string | null,
    opts: { sentAt?: string } = {},
  ) {
    const id = randomUUID();
    await getTestDb().execute(sql`
      INSERT INTO tickets (id, org_id, partner_id, device_id, subject, source, ticket_number, internal_number)
      VALUES (${id}, ${orgId}, ${partnerId}, ${deviceId}, 'Printer offline', 'assist', ${`REQ-${id.slice(0, 8)}`}, ${uniqueInternalNumber()})`);
    const [b] = await getTestDb().execute<{ agent_id: string; ownership_epoch: number }>(sql`
      SELECT agent_id, ownership_epoch FROM devices WHERE id = ${originDeviceId}`);
    await getTestDb().execute(sql`
      INSERT INTO assist_requests (org_id, ticket_id, origin_device_id, origin_agent_id, origin_ownership_epoch,
        owner_key, owner_kind, owner_display_name, entry_point, client_nonce, ai_session_id, created_at)
      VALUES (${orgId}, ${id}, ${originDeviceId}, ${b!.agent_id}, ${b!.ownership_epoch},
        'win:S-1-5-21-1', 'windows_sid', 'dlopez', ${sessionId ? 'chat' : 'form'}, ${randomUUID()}, ${sessionId},
        ${opts.sentAt ?? '2030-01-01T00:00:00Z'}::timestamptz)`);
    return id;
  }

  const requestId = async (ticketId: string) => (await getTestDb().execute<{ id: string }>(sql`
    SELECT id FROM assist_requests WHERE ticket_id = ${ticketId}`))[0]!.id;
  const actor: TicketActor = { kind: 'user', userId: env.user.id, name: env.user.name };

  function asTechnician<T>(work: () => Promise<T>) {
    return withDbAccessContext({
      scope: 'partner', orgId: null, currentPartnerId: partnerId, accessiblePartnerIds: [partnerId],
      accessibleOrgIds: [orgA, orgB], userId: env.user.id,
    }, work);
  }

  function merge(sourceTicketId: string, intoTicketId: string) {
    return asTechnician(() => mergeTickets({ sourceTicketId, intoTicketId, notifyRequester: false }, actor));
  }

  async function continueClosedRequest(ticketId: string) {
    await getTestDb().execute(sql`UPDATE tickets SET status = 'closed' WHERE id = ${ticketId}`);
    const [device] = await getTestDb().select({ id: devices.id, agentId: devices.agentId,
      ownershipEpoch: devices.ownershipEpoch, orgId: devices.orgId }).from(devices).where(eq(devices.id, devA1));
    const principal = { principalKind: 'windows_sid' as const, principalKey: 'win:S-1-5-21-1', displayUsername: 'dlopez' };
    const reply = await replyToAssistRequest(device!, principal, await requestId(ticketId),
      { body: 'Continuing the request', attachmentIds: [], clientNonce: randomUUID() }, fn => withDbAccessContext({
        scope: 'organization', orgId: orgA, accessibleOrgIds: [orgA], accessiblePartnerIds: [],
        currentPartnerId: partnerId, userId: null,
      }, fn));
    if (reply?.status !== 201 || !('request' in reply.body)) throw new Error('Expected a continued request');
    const [next] = await getTestDb().select({ ticketId: assistRequests.ticketId, requestId: assistRequests.id })
      .from(assistRequests).where(eq(assistRequests.id, reply.body.request.id));
    return next!;
  }

  async function expectConversationAudit(ticketId: string, sourceTicketId: string) {
    const details = { ticketId, requestId: await requestId(sourceTicketId), sourceTicketId };
    await vi.waitFor(async () => {
      const rows = await getTestDb().execute<{ details: unknown; org_id: string; actor_id: string }>(sql`
        SELECT details, org_id, actor_id FROM audit_logs
        WHERE action = 'ticket.assist_conversation.view' AND resource_id = ${ticketId}`);
      expect([...rows]).toEqual([{ details, org_id: orgA, actor_id: env.user.id }]);
    }, { timeout: 10_000, interval: 200 });
  }

  async function fold(sourceTicketId: string, intoTicketId: string) {
    await getTestDb().update(assistRequests).set({ foldedIntoRequestId: await requestId(intoTicketId) })
      .where(eq(assistRequests.ticketId, sourceTicketId));
  }

  async function chat(text: string, startedAt: string) {
    const sessionId = await aiSession(orgA, devA1);
    await getTestDb().execute(sql`UPDATE ai_sessions SET created_at = ${startedAt}::timestamp WHERE id = ${sessionId}`);
    await message(sessionId, { role: 'user', content: text, at: startedAt });
    const ticketId = await assistTicket(orgA, devA1, devA1, sessionId);
    const [ticket] = await getTestDb().execute<{ number: string }>(sql`SELECT internal_number AS number FROM tickets WHERE id = ${ticketId}`);
    return { requestId: await requestId(ticketId), ticketId, ticketNumber: ticket!.number, startedAt };
  }

  return { env, partnerId, orgA, orgB, siteA, siteA2, devA1, devA2, devB1, partner: env.token, orgUser, aiSession, message, assistTicket, requestId, actor, asTechnician, merge, fold, chat, continueClosedRequest, expectConversationAudit };
}

const conversation = (token: string, ticketId: string, suffix = '') => get(token, `/tickets/${ticketId}/assist-conversation${suffix}`);
const hasConversation = async (token: string, ticketId: string) => (await get(token, `/tickets/${ticketId}`)).body.data.assist?.hasConversation;

describe('GET /tickets/:id/assist-conversation (#13240 W07)', () => {
  it('returns the linked session\'s user and assistant text only, and records the read', async () => {
    const w = await world();
    const s = await w.aiSession(w.orgA, w.devA1);
    // Every kind the message table holds.
    await w.message(s, { role: 'system', content: 'SYSTEM-PROMPT', at: '2026-12-07T10:00:00Z' });
    await w.message(s, { role: 'user', content: 'The printer is offline', at: '2026-12-07T10:00:01Z' });
    await w.message(s, {
      role: 'assistant', content: 'Let me check.', at: '2026-12-07T10:00:02Z',
      blocks: [
        { type: 'thinking', thinking: 'REASONING' },
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 't1', name: 'check_service', input: { arg: 'TOOL-INPUT' } },
      ],
    });
    await w.message(s, { role: 'tool_use', content: 'TOOL-CALL', toolName: 'check_service', toolUseId: 't1', at: '2026-12-07T10:00:03Z' });
    await w.message(s, { role: 'tool_result', content: 'TOOL-RESULT', toolName: 'check_service', toolUseId: 't1', at: '2026-12-07T10:00:04Z' });
    await w.message(s, { role: 'user', content: null, blocks: [{ type: 'image', source: { type: 'base64', data: 'ATTACHMENT' } }], at: '2026-12-07T10:00:05Z' });
    await w.message(s, { role: 'assistant', content: 'REFUSAL-CARD', blocks: [{ type: 'model_refusal', category: 'x' }], at: '2026-12-07T10:00:06Z' });
    await w.message(s, { role: 'assistant', content: '{"t":"TOPOLOGY"}', blocks: [{ type: 'topology_explanation', explanation: {} }], at: '2026-12-07T10:00:07Z' });
    await w.message(s, { role: 'assistant', content: 'The spooler is restarted.', at: '2026-12-07T10:00:08Z' });
    const ticketId = await w.assistTicket(w.orgA, w.devA1, w.devA1, s);

    const res = await conversation(w.partner, ticketId);
    expect(res.status).toBe(200);
    expect(res.cache).toBe('private, no-store');
    expect(res.body).toEqual({
      messages: [
        { role: 'user', text: 'The printer is offline', createdAt: '2026-12-07T10:00:01.000Z' },
        { role: 'assistant', text: 'Let me check.', createdAt: '2026-12-07T10:00:02.000Z' },
        { role: 'assistant', text: 'The spooler is restarted.', createdAt: '2026-12-07T10:00:08.000Z' },
      ],
      truncated: false,
      shortened: false,
      source: null,
      related: [],
    });
    const raw = JSON.stringify(res.body);
    for (const marker of ['SYSTEM-PROMPT', 'REASONING', 'TOOL-INPUT', 'TOOL-CALL', 'TOOL-RESULT', 'ATTACHMENT', 'REFUSAL-CARD', 'TOPOLOGY']) {
      expect(raw).not.toContain(marker);
    }

    await w.expectConversationAudit(ticketId, ticketId);
  }, 120_000);

  it('the session id cannot be chosen by the caller', async () => {
    const w = await world();
    const mine = await w.aiSession(w.orgA, w.devA1);
    await w.message(mine, { role: 'user', content: 'linked', at: '2026-12-07T10:00:01Z' });
    const other = await w.aiSession(w.orgA, w.devA1);
    await w.message(other, { role: 'user', content: 'NOT-LINKED', at: '2026-12-07T10:00:01Z' });
    const ticketId = await w.assistTicket(w.orgA, w.devA1, w.devA1, mine);

    const res = await conversation(w.partner, ticketId, `?sessionId=${other}`);
    expect(res.status).toBe(200);
    expect(res.body.messages.map((m: { text: string }) => m.text)).toEqual(['linked']);
  }, 120_000);

  it('404 for a ticket with no linked session, and for a linked session in another org or on another device', async () => {
    const w = await world();
    const unlinked = await w.assistTicket(w.orgA, w.devA1, w.devA1, null);
    const otherOrg = await w.assistTicket(w.orgA, w.devA1, w.devA1, await w.aiSession(w.orgB, w.devB1));
    const otherDevice = await w.assistTicket(w.orgA, w.devA1, w.devA1, await w.aiSession(w.orgA, w.devA2));
    for (const id of [unlinked, otherOrg, otherDevice]) {
      const res = await conversation(w.partner, id);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Conversation not found', code: 'NOT_FOUND' });
    }
  }, 120_000);

  it('a caller of another org gets 404; a site-restricted caller reads only conversations from computers in its sites', async () => {
    const w = await world();
    const s = await w.aiSession(w.orgA, w.devA1);
    await w.message(s, { role: 'user', content: 'hello', at: '2026-12-07T10:00:01Z' });
    const inSite = await w.assistTicket(w.orgA, w.devA1, w.devA1, s);
    const s2 = await w.aiSession(w.orgA, w.devA2);
    await w.message(s2, { role: 'user', content: 'hello', at: '2026-12-07T10:00:01Z' });
    const outOfSite = await w.assistTicket(w.orgA, w.devA2, w.devA2, s2);

    const orgB = await w.orgUser(w.orgB, null);
    const nf = await conversation(orgB, inSite);
    expect(nf.status).toBe(404);
    expect(nf.body).toEqual({ error: 'Conversation not found', code: 'NOT_FOUND' });

    const siteRestricted = await w.orgUser(w.orgA, [w.siteA]);
    const ok = await conversation(siteRestricted, inSite);
    expect(ok.status).toBe(200);
    expect(ok.body.messages).toHaveLength(1);
    expect((await conversation(siteRestricted, outOfSite)).status).toBe(404);

    // A ticket the restricted caller can open (deviceless) whose request came
    // from a computer outside its sites: the ticket opens, the conversation does not.
    const crossSite = await w.assistTicket(w.orgA, null, w.devA2, await w.aiSession(w.orgA, w.devA2));
    expect((await get(siteRestricted, `/tickets/${crossSite}`)).status).toBe(200);
    expect((await conversation(siteRestricted, crossSite)).status).toBe(404);
    expect((await conversation(w.partner, crossSite)).status).toBe(200);
    // The link is offered exactly when the conversation opens.
    expect(await hasConversation(siteRestricted, crossSite)).toBe(false);
    expect(await hasConversation(w.partner, crossSite)).toBe(true);
    expect(await hasConversation(siteRestricted, inSite)).toBe(true);
  }, 120_000);

  it('serves the newest 500 messages and cuts a long text, saying it truncated', async () => {
    const w = await world();
    const s = await w.aiSession(w.orgA, w.devA1);
    await getTestDb().execute(sql`
      INSERT INTO ai_messages (session_id, role, content, created_at)
      SELECT ${s}, 'user', 'm' || g, timestamp '2026-12-07 00:00:00' + g * interval '1 second'
      FROM generate_series(1, 501) AS g`);
    // A tool row newer than all of them does not count toward the bound.
    await w.message(s, { role: 'tool_result', content: 'x', toolName: 't', toolUseId: 't1', at: '2026-12-08T00:00:00Z' });
    const ticketId = await w.assistTicket(w.orgA, w.devA1, w.devA1, s);

    const res = await conversation(w.partner, ticketId);
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(res.body.messages).toHaveLength(500);
    expect(res.body.messages[0].text).toBe('m2');
    expect(res.body.messages[499].text).toBe('m501');

    const s2 = await w.aiSession(w.orgA, w.devA1);
    await w.message(s2, { role: 'assistant', content: 'a'.repeat(20_010), at: '2026-12-07T10:00:01Z' });
    const long = await conversation(w.partner, await w.assistTicket(w.orgA, w.devA1, w.devA1, s2));
    expect(long.body.truncated).toBe(false);
    expect(long.body.shortened).toBe(true);
    expect(long.body.messages[0].text).toHaveLength(20_000);
    expect(long.body.messages[0].text.endsWith('…')).toBe(true);
  }, 120_000);
  it('uses the originating handoff time for direct and inherited conversation reads in every time zone', async () => {
    const w = await world();
    const s = await w.aiSession(w.orgA, w.devA1);
    const sentAt = '2026-12-07T10:00:00.500000Z';
    const ticketId = await w.assistTicket(w.orgA, w.devA1, w.devA1, s, { sentAt });
    // One message a microsecond before the request, one at it, one a microsecond after (UTC wall clock).
    for (const [text, offset] of [['before', '-1'], ['at', '0'], ['after', '1']] as const) {
      await getTestDb().execute(sql`
        INSERT INTO ai_messages (session_id, role, content, created_at)
        SELECT ${s}, 'user', ${text}, (created_at AT TIME ZONE 'UTC') + ${offset}::int * interval '1 microsecond'
        FROM assist_requests WHERE ticket_id = ${ticketId}`);
    }

    const res = await conversation(w.partner, ticketId);
    expect(res.status).toBe(200);
    expect(res.body.messages.map((m: { text: string }) => m.text)).toEqual(['before', 'at']);

    const later = await w.assistTicket(w.orgA, w.devA1, w.devA1, null, { sentAt: '2026-12-08T00:00:00Z' });
    await w.merge(ticketId, later);
    const inherited = await conversation(w.partner, later);
    expect(inherited.status).toBe(200);
    expect(inherited.body.messages).toEqual(res.body.messages);
    await w.expectConversationAudit(later, ticketId);

    // The route's own bound, read under time zones far from UTC.
    for (const zone of ['Pacific/Kiritimati', 'America/Los_Angeles', 'UTC']) {
      const texts = await getTestDb().transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL TIME ZONE '${zone}'`));
        const [req] = await tx.select({ sentAt: requestSentAtUtc() }).from(assistRequests).where(eq(assistRequests.ticketId, ticketId));
        const rows = await tx.select({ content: aiMessages.content }).from(aiMessages)
          .where(and(eq(aiMessages.sessionId, s), writtenAtOrBefore(req!.sentAt)))
          .orderBy(aiMessages.createdAt);
        return rows.map((r) => r.content);
      });
      expect(texts, zone).toEqual(['before', 'at']);
    }
  }, 120_000);

  it('a request whose origin computer is gone: 404, and no link', async () => {
    const w = await world();
    const s = await w.aiSession(w.orgA, w.devA1);
    await w.message(s, { role: 'user', content: 'hello', at: '2026-12-07T10:00:01Z' });
    const ticketId = await w.assistTicket(w.orgA, null, w.devA1, s);
    expect(await hasConversation(w.partner, ticketId)).toBe(true);
    // What the device delete leaves behind (ON DELETE SET NULL).
    await getTestDb().execute(sql`UPDATE assist_requests SET origin_device_id = NULL WHERE ticket_id = ${ticketId}`);
    expect((await conversation(w.partner, ticketId)).status).toBe(404);
    expect(await hasConversation(w.partner, ticketId)).toBe(false);
  }, 120_000);

  it('a partner caller whose organization access excludes the ticket\'s org gets 404', async () => {
    const w = await world();
    const s = await w.aiSession(w.orgA, w.devA1);
    await w.message(s, { role: 'user', content: 'hello', at: '2026-12-07T10:00:01Z' });
    const ticketId = await w.assistTicket(w.orgA, w.devA1, w.devA1, s);
    expect((await conversation(w.partner, ticketId)).status).toBe(200);
    await getTestDb().execute(sql`
      UPDATE partner_users SET org_access = 'selected', org_ids = ARRAY[${w.orgB}::uuid] WHERE user_id = ${w.env.user.id}`);
    const res = await conversation(w.partner, ticketId);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Conversation not found', code: 'NOT_FOUND' });
  }, 120_000);

  it('carries the conversation link and the request for a person through a merge and continuation', async () => {
    const w = await world();
    const source = await w.chat('Original handoff', '2024-02-01T00:00:00.000Z');
    const survivor = await w.assistTicket(w.orgA, w.devA1, w.devA1, null);
    await getTestDb().update(assistRequests).set({ wantsPerson: true }).where(eq(assistRequests.id, source.requestId));
    await w.merge(source.ticketId, survivor);

    async function expectHandoff(ticketId: string, wantsPerson: boolean) {
      const response = await conversation(w.partner, ticketId);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        messages: [{ role: 'user', text: 'Original handoff', createdAt: source.startedAt }],
        truncated: false, shortened: false, related: [],
        source: ticketId === source.ticketId ? null : { ticketId: source.ticketId, ticketNumber: source.ticketNumber },
      });
      expect((await get(w.partner, `/tickets/${ticketId}`)).body.data.assist)
        .toMatchObject({ hasConversation: true, wantsPerson });
    }
    await expectHandoff(source.ticketId, false);
    await expectHandoff(survivor, true);
    const wantsPerson = () => get(w.partner, '/tickets?wantsPerson=true&showMerged=true&limit=100');
    expect((await wantsPerson()).body.data.map((row: { id: string }) => row.id)).toEqual([survivor]);

    const next = await w.continueClosedRequest(survivor);
    await expectHandoff(next.ticketId, true);
    expect((await wantsPerson()).body.data.map((row: { id: string }) => row.id)).toEqual([next.ticketId]);
    await getTestDb().update(assistRequests).set({ wantsPerson: false }).where(eq(assistRequests.id, next.requestId));
    await expectHandoff(next.ticketId, false);
    const flagged = await wantsPerson();
    expect(flagged.status).toBe(200);
    expect(flagged.body.data).toEqual([]);
  }, 120_000);

  it('requires a live request on the merge survivor and preserves the source handoff on refusal', async () => {
    const w = await world();
    const reopened = await w.assistTicket(w.orgA, w.devA1, w.devA1, null);
    const continuation = await w.continueClosedRequest(reopened);
    await w.asTechnician(() => changeTicketStatus(reopened, { status: 'open' }, {}, w.actor));
    const source = await w.assistTicket(w.orgA, w.devA1, w.devA1, null);
    await getTestDb().update(assistRequests).set({ wantsPerson: true }).where(eq(assistRequests.ticketId, source));
    await expect(w.merge(source, reopened)).rejects.toMatchObject({ code: 'MERGE_SURVIVOR_INELIGIBLE' });
    expect((await get(w.partner, `/tickets/${source}`)).body.data.assist.wantsPerson).toBe(true);
    expect((await get(w.partner, `/tickets/${continuation.ticketId}`)).body.data.assist.wantsPerson).toBe(false);
    const [old] = await getTestDb().select({ head: assistRequests.foldedIntoRequestId })
      .from(assistRequests).where(eq(assistRequests.ticketId, reopened));
    expect(old?.head).toBe(continuation.requestId);
  }, 120_000);

  it('serves the ticket’s own conversation and orders related conversations by their start time', async () => {
    const w = await world();
    const older = await w.chat('First chat', '2024-02-01T00:00:00.000Z');
    const newer = await w.chat('Second chat', '2024-02-02T00:00:00.000Z');
    const head = await w.chat('Surviving chat', '2024-01-01T00:00:00.000Z');
    await w.merge(newer.ticketId, head.ticketId);
    await w.merge(older.ticketId, head.ticketId);
    const response = await conversation(w.partner, head.ticketId);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      messages: [{ role: 'user', text: 'Surviving chat', createdAt: head.startedAt }],
      truncated: false, shortened: false, source: null, related: [newer, older],
    });
    for (const [entry, text] of [[newer, 'Second chat'], [older, 'First chat']] as const) {
      const own = await conversation(w.partner, entry.ticketId);
      expect(own.status).toBe(200);
      expect(own.body).toEqual({
        messages: [{ role: 'user', text, createdAt: entry.startedAt }],
        truncated: false, shortened: false, source: null, related: [],
      });
      await w.expectConversationAudit(entry.ticketId, entry.ticketId);
    }
  }, 120_000);

  it('serves the nearest readable conversation and confines every related entry to the same owner, device, organization and site scope', async () => {
    const w = await world();
    const head = await w.assistTicket(w.orgA, w.devA1, w.devA1, null);
    const near = await w.chat('Nearest', '2024-01-01T00:00:00.000Z');
    const far = await w.chat('Earlier request', '2024-02-01T00:00:00.000Z');
    await w.fold(far.ticketId, near.ticketId);
    await w.fold(near.ticketId, head);
    const otherOwner = await w.chat('Separate owner', '2024-01-01T00:00:00.000Z');
    await getTestDb().update(assistRequests).set({ ownerKey: 'win:S-1-5-21-2' })
      .where(eq(assistRequests.id, otherOwner.requestId));
    const otherDevice = await w.assistTicket(w.orgA, w.devA1, w.devA2, await w.aiSession(w.orgA, w.devA2));
    const otherOrg = await w.assistTicket(w.orgB, w.devB1, w.devA1, await w.aiSession(w.orgB, w.devA1));
    const otherInstall = await w.chat('Separate install', '2024-01-01T00:00:00.000Z');
    await getTestDb().update(assistRequests).set({ originAgentId: randomUUID() })
      .where(eq(assistRequests.id, otherInstall.requestId));
    const otherEpoch = await w.chat('Separate ownership epoch', '2024-01-01T00:00:00.000Z');
    await getTestDb().update(assistRequests).set({ originOwnershipEpoch: sql`${assistRequests.originOwnershipEpoch} + 1` })
      .where(eq(assistRequests.id, otherEpoch.requestId));
    for (const excluded of [otherOwner.ticketId, otherDevice, otherOrg, otherInstall.ticketId, otherEpoch.ticketId]) await w.fold(excluded, head);
    const headConversation = await conversation(w.partner, head);
    expect(headConversation.status).toBe(200);
    expect(headConversation.body).toEqual({
      messages: [{ role: 'user', text: 'Nearest', createdAt: near.startedAt }],
      truncated: false, shortened: false, related: [far],
      source: { ticketId: near.ticketId, ticketNumber: near.ticketNumber },
    });

    await getTestDb().execute(sql`UPDATE tickets SET device_id = ${w.devA2} WHERE id = ${far.ticketId}`);
    const siteUser = await w.orgUser(w.orgA, [w.siteA]);
    const restricted = await conversation(siteUser, head);
    expect(restricted.status).toBe(200);
    expect(restricted.body).toEqual({ ...headConversation.body, related: [] });
    const common404 = { error: 'Conversation not found', code: 'NOT_FOUND' };
    for (const hidden of [
      await conversation(siteUser, far.ticketId),
      await conversation(await w.orgUser(w.orgB, null), head),
      await conversation(await w.orgUser(w.orgA, [w.siteA2]), head),
    ]) {
      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual(common404);
    }
    await getTestDb().execute(sql`UPDATE tickets SET device_id = ${w.devA2} WHERE id = ${near.ticketId}`);
    expect((await conversation(siteUser, head)).body).toEqual(common404);
    expect(await hasConversation(siteUser, head)).toBe(false);
  }, 120_000);

  it('includes the conversation at 64 folds and visits each request in a cycle once', async () => {
    const w = await world();
    const edge = await w.chat('At the boundary', '2024-01-01T00:00:00.000Z');
    const beyond = await w.chat('One fold farther', '2024-02-01T00:00:00.000Z');
    await w.fold(beyond.ticketId, edge.ticketId);
    let head = edge.ticketId;
    for (let hop = 0; hop < 64; hop++) {
      const next = await w.assistTicket(w.orgA, w.devA1, w.devA1, null);
      await w.fold(head, next);
      head = next;
    }
    const bounded = await conversation(w.partner, head);
    expect(bounded.status).toBe(200);
    expect(bounded.body).toEqual({
      messages: [{ role: 'user', text: 'At the boundary', createdAt: edge.startedAt }],
      source: { ticketId: edge.ticketId, ticketNumber: edge.ticketNumber },
      truncated: false, shortened: false, related: [],
    });

    await w.fold(edge.ticketId, beyond.ticketId);
    const cycle = await conversation(w.partner, edge.ticketId);
    expect(cycle.status).toBe(200);
    expect(cycle.body.related).toEqual([beyond]);
  }, 240_000);

  it('rows of odd shapes never take a place: 500 real messages plus odd rows show exactly 500', async () => {
    const w = await world();
    const s = await w.aiSession(w.orgA, w.devA1);
    await getTestDb().execute(sql`
      INSERT INTO ai_messages (session_id, role, content, created_at)
      SELECT ${s}, 'user', 'm' || g, timestamp '2026-12-07 00:00:00' + g * interval '1 second'
      FROM generate_series(1, 500) AS g`);
    const odd: unknown[] = [
      [[{ type: 'text', text: 'NESTED' }]],
      [{ type: ['text'], text: 'ARRAYTYPE' }],
      [{ type: 'text', text: '' }],
      [{ type: 'text', text: { v: 'OBJECTTEXT' } }],
      { type: 'text', text: 'NOTARRAY' },
    ];
    let i = 0;
    for (const blocks of odd) {
      i += 1;
      await w.message(s, { role: 'assistant', content: 'ODD-CONTENT', blocks, at: `2026-12-08T00:00:0${i}Z` });
    }
    const ticketId = await w.assistTicket(w.orgA, w.devA1, w.devA1, s);

    const res = await conversation(w.partner, ticketId);
    expect(res.status).toBe(200);
    expect(res.body.messages).toHaveLength(500);
    expect(res.body.truncated).toBe(false);
    expect(res.body.messages[0].text).toBe('m1');
    expect(JSON.stringify(res.body)).not.toMatch(/ODD-CONTENT|NESTED|ARRAYTYPE|OBJECTTEXT|NOTARRAY/);
  }, 120_000);
});
