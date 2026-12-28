/**
 * Endpoint live chat W03 (#8743) against real Postgres: the open / message /
 * close service, the chat command-result handlers, the agent reply ingest and
 * the caller-scoped reads. Command dispatch, settings, branding and the Redis
 * limiters are injected (ChatDeps), so this file proves the SQL and the state
 * machine, not the transport.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { ENDPOINT_CHAT_RETIRED_AGENT_VERSION, agentSupportsEndpointChat } from '@breeze/shared';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { endpointConversationMessages, endpointConversations } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import {
  closeEndpointChat,
  openEndpointChat,
  sendEndpointChatMessage,
  type ChatDeps,
} from '../../services/endpointMessaging/chat';
import { attachOpenCommand, insertOpeningConversation, markOpenFailed } from '../../services/endpointMessaging/chatStore';
import { handleChatMessageResult, handleChatOpenResult } from '../../services/endpointMessaging/chatResults';
import { recordChatReply } from '../../services/endpointMessaging/chatReplies';
import { findConversationForCaller, listDeviceConversations, readConversationMessages } from '../../services/endpointMessaging/chatReads';
import { runEndpointChatRetentionOnce } from '../../jobs/endpointMessageRetention';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

// An agent that still runs chat commands (below ENDPOINT_CHAT_RETIRED_AGENT_VERSION).
const LEGACY_CHAT_AGENT_VERSION = '0.132.9';

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
function orgCtx(orgId: string, partnerId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null, currentPartnerId: partnerId };
}
const asOrg = <T>(orgId: string, partnerId: string, fn: () => Promise<T>) =>
  runOutsideDbContext(() => withDbAccessContext(orgCtx(orgId, partnerId), fn));

function fakeAuth(userId: string, orgId: string): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: userId, email: 'tech@example.test', name: 'Sam Tech', isPlatformAdmin: false },
    scope: 'organization',
    orgId,
    partnerId: null,
    accessibleOrgIds: [orgId],
    orgCondition: (col: PgColumn): SQL | undefined => eq(col, orgId),
    canAccessOrg: (id: string) => id === orgId,
  } as unknown as AuthContext;
}

interface Dispatched { deviceId: string; type: string; payload: Record<string, unknown>; options: Record<string, unknown> }

function fakeDeps(over: Partial<ChatDeps> = {}) {
  const dispatched: Dispatched[] = [];
  const deps: Partial<ChatDeps> = {
    dispatch: async (deviceId, type, payload, options) => {
      dispatched.push({ deviceId, type, payload, options });
      return { command: { id: randomUUID() } as never, delivery: 'delivered' };
    },
    chatSettings: async () => ({ enabled: true, allowUserReply: true }),
    branding: async () => ({ partnerId: 'p', senderIdentity: 'partner' as const, branding: { companyName: 'Acme IT', displayName: 'Acme IT', accent: null } }),
    messageLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }),
    ...over,
  };
  return { deps, dispatched };
}

interface Fixture { partnerId: string; orgA: string; orgB: string; siteA: string; siteA2: string; devA: string; devA2: string; devB: string; devMac: string; userId: string }

async function seed(): Promise<Fixture> {
  const partnerId = (await createPartner()).id;
  const orgA = (await createOrganization({ partnerId })).id;
  const orgB = (await createOrganization({ partnerId })).id;
  const siteA = (await createSite({ orgId: orgA }))!.id;
  const siteA2 = (await createSite({ orgId: orgA }))!.id;
  const siteB = (await createSite({ orgId: orgB }))!.id;
  const devA = (await createDevice({ orgId: orgA, siteId: siteA })).id;
  const devA2 = (await createDevice({ orgId: orgA, siteId: siteA2 })).id;
  const devB = (await createDevice({ orgId: orgB, siteId: siteB })).id;
  const devMac = (await createDevice({ orgId: orgA, siteId: siteA })).id;
  await getTestDb().execute(sql`UPDATE devices SET agent_version = ${LEGACY_CHAT_AGENT_VERSION}, status = 'online' WHERE id IN (${devA}::uuid, ${devA2}::uuid, ${devB}::uuid, ${devMac}::uuid)`);
  await getTestDb().execute(sql`UPDATE devices SET os_type = 'macos' WHERE id = ${devMac}::uuid`);
  const userId = (await createUser({ partnerId, orgId: orgA, email: `chat-${randomUUID()}@ec.test` })).id;
  return { partnerId, orgA, orgB, siteA, siteA2, devA, devA2, devB, devMac, userId };
}

const opened = (f: Fixture, conversationId = randomUUID(), deviceId = f.devA) => ({ conversationId, deviceId, body: 'Hi, this is IT. Got a minute?' });

// Model a chat already in flight when new ticket-less opens were retired.
async function seedOpening(f: Fixture, input: ReturnType<typeof opened>, allowUserReply = true) {
  const result = await insertOpeningConversation({
    id: input.conversationId, orgId: f.orgA, deviceId: input.deviceId,
    openedBy: f.userId, allowUserReply, body: input.body,
  });
  if (result.kind !== 'created') throw new Error(result.kind);
  await attachOpenCommand(input.conversationId, result.message.id, randomUUID());
  return { conversationId: input.conversationId, chatMessageId: result.message.id };
}

async function openAndConfirm(f: Fixture, auth: AuthContext) {
  const payload = await seedOpening(f, opened(f));
  expect((await asOrg(f.orgA, f.partnerId, () => findConversationForCaller({
    auth, conversationId: payload.conversationId,
  })))?.conversation.status).toBe('opening');
  await asOrg(f.orgA, f.partnerId, () => handleChatOpenResult({
    command: { payload } as never,
    commandId: randomUUID(),
    resolvedDeviceId: f.devA,
    result: { status: 'completed' },
    stdout: JSON.stringify({ delivered: true, surface: 'assist', username: 'alice', winSessionId: 1 }),
  } as never));
  return payload.conversationId;
}

const conv = (id: string) => sys(async () => (await db.select().from(endpointConversations).where(eq(endpointConversations.id, id)))[0]);
const msgs = (id: string) => sys(() => db.select().from(endpointConversationMessages).where(eq(endpointConversationMessages.conversationId, id)));

describe('endpoint chat flow (real Postgres)', () => {
  let f: Fixture;
  let auth: AuthContext;
  beforeEach(async () => {
    f = await seed();
    auth = fakeAuth(f.userId, f.orgA);
  });

  it('refuses a new chat without persisting a conversation, message or command', async () => {
    const { deps, dispatched } = fakeDeps();
    const input = opened(f);
    const out = await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, input));
    expect(out).toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
    expect(await conv(input.conversationId)).toBeUndefined();
    expect(await msgs(input.conversationId)).toEqual([]);
    expect(dispatched).toHaveLength(0);
  });

  it('replays a saved allowUserReply=false even when device settings now allow replies', async () => {
    const { deps, dispatched } = fakeDeps();
    const input = opened(f);
    await seedOpening(f, input, false);
    const out = await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, input));
    expect(out).toMatchObject({ ok: true, status: 200, conversation: { allowUserReply: false } });
    expect(dispatched).toHaveLength(0);
  });

  it('a retry with the same conversation id replays without a second dispatch', async () => {
    const { deps, dispatched } = fakeDeps();
    const input = opened(f);
    await seedOpening(f, input);
    const again = await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, input));
    expect(again).toMatchObject({ ok: true, status: 200, replay: true, messages: [{ body: input.body }] });
    expect(dispatched).toHaveLength(0);
    expect(await msgs(input.conversationId)).toMatchObject([{
      direction: 'to_user', senderUserId: f.userId, clientNonce: input.conversationId,
    }]);
    expect((await conv(input.conversationId))?.openCommandId).toBeTruthy();
  });

  it('refuses a second live chat without disclosing the existing id', async () => {
    const { deps } = fakeDeps();
    await seedOpening(f, opened(f));
    const second = await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, opened(f)));
    expect(second).toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
  });

  it('another org\'s device, or a site the caller cannot reach, is device_not_found and writes nothing', async () => {
    const { deps, dispatched } = fakeDeps();
    const foreign = opened(f, randomUUID(), f.devB);
    expect(await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, foreign)))
      .toMatchObject({ ok: false, status: 404, body: { error: 'device_not_found' } });
    const siteBlocked = opened(f, randomUUID(), f.devA2);
    expect(await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, permissions: { allowedSiteIds: [f.siteA] }, deps }, siteBlocked)))
      .toMatchObject({ ok: false, status: 404, body: { error: 'device_not_found' } });
    expect(dispatched).toHaveLength(0);
    expect(await conv(foreign.conversationId)).toBeUndefined();
    expect(await conv(siteBlocked.conversationId)).toBeUndefined();
  });

  it('refuses non-Windows, old agents, offline devices and a disabled rollout flag before creating anything', async () => {
    const { deps, dispatched } = fakeDeps();
    const mac = opened(f, randomUUID(), f.devMac);
    expect(await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, mac))).toMatchObject({ ok: false, status: 409, body: { error: 'chat_retired' } });

    await getTestDb().execute(sql`UPDATE devices SET agent_version = '0.123.0' WHERE id = ${f.devA}::uuid`);
    expect(await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, opened(f)))).toMatchObject({ ok: false, status: 409, body: { error: 'chat_retired' } });
    await getTestDb().execute(sql`UPDATE devices SET agent_version = ${LEGACY_CHAT_AGENT_VERSION}, status = 'offline' WHERE id = ${f.devA}::uuid`);
    expect(await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, opened(f)))).toMatchObject({ ok: false, status: 409, body: { error: 'chat_retired' } });
    await getTestDb().execute(sql`UPDATE devices SET status = 'online' WHERE id = ${f.devA}::uuid`);

    const off = fakeDeps({ chatSettings: async () => ({ enabled: false, allowUserReply: true }) });
    expect(await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps: off.deps }, opened(f))))
      .toMatchObject({ ok: false, status: 409, body: { error: 'chat_retired' } });
    expect(dispatched).toHaveLength(0);
    expect(off.dispatched).toHaveLength(0);
    expect(await sys(() => db.select().from(endpointConversations).where(eq(endpointConversations.orgId, f.orgA)))).toEqual([]);
  });

  it('a failed legacy dispatch stays failed and a new chat is retired', async () => {
    const input = opened(f);
    const payload = await seedOpening(f, input);
    await markOpenFailed(input.conversationId, payload.chatMessageId, 'device_offline');
    expect(await conv(input.conversationId)).toMatchObject({ status: 'failed', errorCode: 'device_offline' });
    const { deps } = fakeDeps();
    expect(await asOrg(f.orgA, f.partnerId, () => openEndpointChat({ auth, deps }, opened(f))))
      .toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
  });

  it('a chat_open result opens the conversation with the attested user; a failure records the agent code', async () => {
    const id = await openAndConfirm(f, auth);
    expect(await conv(id)).toMatchObject({ status: 'open', targetUsername: 'alice', winSessionId: 1 });
    expect((await msgs(id))[0]?.deliveredAt).toBeInstanceOf(Date);

    // Another device's result for that conversation changes nothing.
    await sys(() => db.update(endpointConversations).set({ status: 'closed' }).where(eq(endpointConversations.id, id)));
    const second = opened(f);
    const payload = await seedOpening(f, second);
    await asOrg(f.orgA, f.partnerId, () => handleChatOpenResult({
      command: { payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA2,
      result: { status: 'completed' }, stdout: '{}',
    } as never));
    expect(await conv(second.conversationId)).toMatchObject({ status: 'opening' });
    await asOrg(f.orgA, f.partnerId, () => handleChatOpenResult({
      command: { payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA,
      result: { status: 'failed', error: 'chat_requires_assist' },
    } as never));
    expect(await conv(second.conversationId)).toMatchObject({ status: 'failed', errorCode: 'chat_requires_assist' });
  });

  it('a technician who closed the chat while it was opening keeps it closed when the open result arrives', async () => {
    const { deps } = fakeDeps();
    const input = opened(f);
    const payload = await seedOpening(f, input);
    await asOrg(f.orgA, f.partnerId, () => closeEndpointChat({ auth, deps }, input.conversationId));
    await asOrg(f.orgA, f.partnerId, () => handleChatOpenResult({
      command: { payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA,
      result: { status: 'completed' }, stdout: '{"username":"alice"}',
    } as never));
    expect(await conv(input.conversationId)).toMatchObject({ status: 'closed', closeReason: 'technician' });
  });

  it('messages: only into an open chat, idempotent per client id, delivered/failed by the chat_message result', async () => {
    const { deps, dispatched } = fakeDeps();
    const input = opened(f);
    const payload = await seedOpening(f, input);
    const early = await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, input.conversationId, { messageId: randomUUID(), body: 'too early' }));
    expect(early).toMatchObject({ ok: false, status: 409, body: { error: 'conversation_not_open' } });

    const id = input.conversationId;
    await asOrg(f.orgA, f.partnerId, () => handleChatOpenResult({
      command: { payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA,
      result: { status: 'completed' }, stdout: '{}',
    } as never));
    const clientId = randomUUID();
    const sent = await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: clientId, body: 'Please restart Outlook.' }));
    expect(sent).toMatchObject({ ok: true, status: 201, message: { direction: 'to_user', body: 'Please restart Outlook.', senderName: 'Sam Tech' } });
    const retry = await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: clientId, body: 'Please restart Outlook.' }));
    expect(retry).toMatchObject({ ok: true, status: 200 });
    const chatMessages = dispatched.filter((d) => d.type === 'chat_message');
    expect(chatMessages).toHaveLength(1);
    expect(chatMessages[0]!.payload).toMatchObject({ conversationId: id, allowUserReply: true, message: { body: 'Please restart Outlook.' } });

    await asOrg(f.orgA, f.partnerId, () => handleChatMessageResult({
      command: { payload: chatMessages[0]!.payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA,
      result: { status: 'failed', error: 'chat_window_failed' },
    } as never));
    const row = (await msgs(id)).find((m) => m.clientNonce === clientId)!;
    expect(row).toMatchObject({ errorCode: 'chat_window_failed', deliveredAt: null });
    await asOrg(f.orgA, f.partnerId, () => handleChatMessageResult({
      command: { payload: chatMessages[0]!.payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA,
      result: { status: 'completed' },
    } as never));
    expect((await msgs(id)).find((m) => m.clientNonce === clientId)).toMatchObject({ errorCode: null });
  });

  it('switching the rollout flag off stops a chat mid-flight', async () => {
    const id = await openAndConfirm(f, auth);
    const off = fakeDeps({ chatSettings: async () => ({ enabled: false, allowUserReply: true }) });
    expect(await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps: off.deps }, id, { messageId: randomUUID(), body: 'x' })))
      .toMatchObject({ ok: false, status: 403, body: { error: 'feature_disabled' } });
    expect(off.dispatched).toHaveLength(0);
  });

  it('close is idempotent and tells the agent once', async () => {
    const id = await openAndConfirm(f, auth);
    const { deps, dispatched } = fakeDeps();
    const first = await asOrg(f.orgA, f.partnerId, () => closeEndpointChat({ auth, deps }, id));
    expect(first).toMatchObject({ ok: true, alreadyClosed: false, counts: { toUser: 1, fromUser: 0 }, conversation: { status: 'closed', closeReason: 'technician' } });
    const second = await asOrg(f.orgA, f.partnerId, () => closeEndpointChat({ auth, deps }, id));
    expect(second).toMatchObject({ ok: true, alreadyClosed: true });
    expect(dispatched.map((d) => d.type)).toEqual(['chat_close']);
    expect(dispatched[0]!.payload).toEqual({ conversationId: id, reason: 'technician' });
    expect(await conv(id)).toMatchObject({ closedBy: f.userId });
  });

  it('user replies: attested, deduped by nonce, refused for another device, a closed chat or replies off', async () => {
    const id = await openAndConfirm(f, auth);
    const session = { username: 'alice', sid: 'S-1-5-21-1', winSessionId: 1 };
    const nonce = randomUUID();
    const reply = (over: Partial<Parameters<typeof recordChatReply>[0]> = {}) => asOrg(f.orgA, f.partnerId, () => recordChatReply({
      deviceId: f.devA, conversationId: id, clientNonce: nonce, body: 'Sure, go ahead.', session, ...over,
    }, async () => ({ allowed: true, retryAfterSeconds: 0 }), async () => true));

    expect(await reply()).toEqual({ kind: 'accepted', duplicate: false });
    expect(await reply()).toEqual({ kind: 'accepted', duplicate: true });
    expect(await reply({ clientNonce: randomUUID() })).toEqual({ kind: 'accepted', duplicate: false });
    const fromUser = (await msgs(id)).filter((m) => m.direction === 'from_user');
    expect(fromUser).toHaveLength(2);
    expect(fromUser[0]).toMatchObject({ senderSession: session, senderUserId: null, body: 'Sure, go ahead.' });

    expect(await reply({ deviceId: f.devA2, clientNonce: randomUUID() })).toEqual({ kind: 'unknown_conversation' });
    expect(await asOrg(f.orgA, f.partnerId, () => recordChatReply(
      { deviceId: f.devA, conversationId: id, clientNonce: randomUUID(), body: 'x', session },
      async () => ({ allowed: false, retryAfterSeconds: 30 }),
      async () => true,
    ))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 30 });
    expect((await msgs(id)).filter((m) => m.direction === 'from_user')).toHaveLength(2);

    await sys(() => db.update(endpointConversations).set({ allowUserReply: false }).where(eq(endpointConversations.id, id)));
    expect(await reply({ clientNonce: randomUUID() })).toEqual({ kind: 'replies_disabled' });
    await sys(() => db.update(endpointConversations).set({ status: 'closed' }).where(eq(endpointConversations.id, id)));
    expect(await reply({ clientNonce: randomUUID() })).toEqual({ kind: 'conversation_closed' });
  });

  it('reads are caller-scoped: org B and a site-restricted caller see nothing; since filters the transcript', async () => {
    const id = await openAndConfirm(f, auth);
    const authB = fakeAuth(f.userId, f.orgB);
    expect(await asOrg(f.orgB, f.partnerId, () => findConversationForCaller({ auth: authB, conversationId: id }))).toBeNull();
    expect(await asOrg(f.orgA, f.partnerId, () => findConversationForCaller({ auth, permissions: { allowedSiteIds: [f.siteA2] }, conversationId: id }))).toBeNull();
    expect(await asOrg(f.orgA, f.partnerId, () => listDeviceConversations({ auth, permissions: { allowedSiteIds: [f.siteA2] }, deviceId: f.devA }))).toEqual([]);

    const list = await asOrg(f.orgA, f.partnerId, () => listDeviceConversations({ auth, deviceId: f.devA }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, status: 'open', openedBy: { id: f.userId } });

    const all = await asOrg(f.orgA, f.partnerId, () => readConversationMessages(id));
    expect(all).toHaveLength(1);
    // Beyond the poll overlap, nothing unchanged comes back.
    const after = await asOrg(f.orgA, f.partnerId, () => readConversationMessages(id, new Date(new Date(all[0]!.updatedAt).getTime() + 10_000)));
    expect(after).toEqual([]);
  });

  it('retention: idle chats expire, unconfirmed opens time out, old bodies purge, old history deletes; the agent is told', async () => {
    const now = new Date();
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
    const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
    const insertConv = (deviceId: string, status: 'opening' | 'open' | 'closed', at: Date) => sys(async () => {
      const [c] = await db.insert(endpointConversations).values({
        orgId: f.orgA, deviceId, status, allowUserReply: true, lastActivityAt: at, createdAt: at,
      }).returning({ id: endpointConversations.id });
      await db.insert(endpointConversationMessages).values({
        conversationId: c!.id, orgId: f.orgA, deviceId, direction: 'to_user', body: 'hello', bodyLength: 5,
        clientNonce: randomUUID(), createdAt: at,
      });
      return c!.id;
    });
    const idle = await insertConv(f.devA, 'open', minutesAgo(31));
    const fresh = await insertConv(f.devA2, 'open', minutesAgo(5));
    const stuck = await insertConv(f.devMac, 'opening', minutesAgo(3));
    const old = await insertConv(f.devA, 'closed', daysAgo(91));
    const ancient = await insertConv(f.devA, 'closed', daysAgo(400));

    // A previously cleared message must not hide the remaining text.
    await sys(() => db.insert(endpointConversationMessages).values({
      conversationId: old, orgId: f.orgA, deviceId: f.devA, direction: 'to_user',
      body: null, bodyLength: 7, bodyPurgedAt: daysAgo(1), createdAt: daysAgo(92), clientNonce: randomUUID(),
    }));
    const history = () => asOrg(f.orgA, f.partnerId, () => listDeviceConversations({ auth, deviceId: f.devA }));
    expect(await history()).toContainEqual(expect.objectContaining({ id: old, hasText: true }));

    const closes: Array<{ deviceId: string; payload: Record<string, unknown>; expectedOrgId: string }> = [];
    const result = await runEndpointChatRetentionOnce(now, async (deviceId, payload, expectedOrgId) => {
      closes.push({ deviceId, payload, expectedOrgId });
    });
    expect(result).toEqual({ idleExpired: 1, opensTimedOut: 1, bodiesPurged: 1, conversationsDeleted: 1 });

    expect(await conv(idle)).toMatchObject({ status: 'expired', closeReason: 'idle' });
    expect((await conv(idle))?.closedAt).toBeInstanceOf(Date);
    expect(await conv(fresh)).toMatchObject({ status: 'open' });
    expect(await conv(stuck)).toMatchObject({ status: 'failed', errorCode: 'open_timeout' });
    const remaining = await history();
    expect(remaining).toContainEqual(expect.objectContaining({ id: old, hasText: false }));
    expect(remaining).toContainEqual(expect.objectContaining({ id: idle, hasText: true }));
    const oldMsg = (await msgs(old)).find((message) => message.bodyLength === 5);
    expect(oldMsg).toMatchObject({ body: null, bodyLength: 5 });
    expect(oldMsg!.bodyPurgedAt).toBeInstanceOf(Date);
    expect(await conv(ancient)).toBeUndefined();
    expect(await msgs(ancient)).toEqual([]);
    // Recent bodies are untouched.
    expect((await msgs(fresh))[0]?.body).toBe('hello');

    expect(closes.map((c) => c.payload.conversationId).sort()).toEqual([idle, stuck].sort());
    expect(closes.find((c) => c.payload.conversationId === idle)).toMatchObject({ deviceId: f.devA, expectedOrgId: f.orgA, payload: { reason: 'idle' } });

    const again = await runEndpointChatRetentionOnce(now, async () => {});
    expect(again).toEqual({ idleExpired: 0, opensTimedOut: 0, bodiesPurged: 0, conversationsDeleted: 0 });
  });

  // ── Review round (#9041) ────────────────────────────────────────────────

  it('a poll since the newest message still returns a message whose delivery failed afterwards', async () => {
    const id = await openAndConfirm(f, auth);
    const { deps, dispatched } = fakeDeps();
    const sent = await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: randomUUID(), body: 'Can you see this?' }));
    if (!sent.ok) throw new Error('send failed');
    // The console cursor is the newest change it has seen.
    const cursor = new Date(sent.message.updatedAt);
    await new Promise((r) => setTimeout(r, 20));
    await asOrg(f.orgA, f.partnerId, () => handleChatMessageResult({
      command: { payload: dispatched[0]!.payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA,
      result: { status: 'failed', error: 'chat_requires_assist' },
    } as never));
    const polled = await asOrg(f.orgA, f.partnerId, () => readConversationMessages(id, cursor));
    expect(polled.find((m) => m.id === sent.message.id)).toMatchObject({ errorCode: 'chat_requires_assist', deliveredAt: null });
  });

  it('a poll overlaps the cursor, so a row that committed late is not skipped', async () => {
    const id = await openAndConfirm(f, auth);
    const all = await asOrg(f.orgA, f.partnerId, () => readConversationMessages(id));
    const last = all[all.length - 1]!;
    // A cursor up to the lookback past a row still returns it (merge dedupes by id).
    const ahead = new Date(new Date(last.updatedAt).getTime() + 2_000);
    expect((await asOrg(f.orgA, f.partnerId, () => readConversationMessages(id, ahead))).map((m) => m.id)).toContain(last.id);
  });

  it('retrying a refused send with the same client id re-dispatches it instead of replaying the failure', async () => {
    const id = await openAndConfirm(f, auth);
    const clientId = randomUUID();
    const refused = fakeDeps({ dispatch: async () => ({ error: 'Device is offline' }) });
    expect(await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps: refused.deps }, id, { messageId: clientId, body: 'hello?' })))
      .toMatchObject({ ok: false, body: { error: 'device_offline', message: { errorCode: 'device_offline' } } });
    const { deps, dispatched } = fakeDeps();
    const retry = await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: clientId, body: 'hello?' }));
    expect(retry).toMatchObject({ ok: true, message: { errorCode: null } });
    expect(dispatched.map((d) => d.type)).toEqual(['chat_message']);
    expect((await msgs(id)).filter((m) => m.clientNonce === clientId)).toHaveLength(1);
    // A retry of a DELIVERED message never re-sends it.
    await asOrg(f.orgA, f.partnerId, () => handleChatMessageResult({
      command: { payload: dispatched[0]!.payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA, result: { status: 'completed' },
    } as never));
    const again = fakeDeps();
    await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps: again.deps }, id, { messageId: clientId, body: 'hello?' }));
    expect(again.dispatched).toHaveLength(0);
  });

  it('an idempotent retry of an accepted message consumes no rate-limit budget', async () => {
    const id = await openAndConfirm(f, auth);
    const clientId = randomUUID();
    let calls = 0;
    const { deps } = fakeDeps({ messageLimit: async () => { calls += 1; return { allowed: true, retryAfterSeconds: 0 }; } });
    await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: clientId, body: 'x' }));
    await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: clientId, body: 'x' }));
    expect(calls).toBe(1);
  });

  it('a technician message never lands in a chat that closed after the status read', async () => {
    const { insertTechMessage } = await import('../../services/endpointMessaging/chatStore');
    const id = await openAndConfirm(f, auth);
    await sys(() => db.update(endpointConversations).set({ status: 'expired' }).where(eq(endpointConversations.id, id)));
    const out = await insertTechMessage({ conversationId: id, orgId: f.orgA, deviceId: f.devA, clientNonce: randomUUID(), senderUserId: f.userId, body: 'late' });
    expect(out).toEqual({ kind: 'not_open' });
    expect(await msgs(id)).toHaveLength(1);
  });

  it('a chat_message result from another device changes nothing', async () => {
    const id = await openAndConfirm(f, auth);
    const { deps, dispatched } = fakeDeps();
    const sent = await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: randomUUID(), body: 'mine' }));
    if (!sent.ok) throw new Error('send failed');
    for (const result of [{ status: 'failed', error: 'chat_window_failed' }, { status: 'completed' }]) {
      await asOrg(f.orgA, f.partnerId, () => handleChatMessageResult({
        command: { payload: dispatched[0]!.payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA2, result,
      } as never));
    }
    expect((await msgs(id)).find((m) => m.id === sent.message.id)).toMatchObject({ errorCode: null, deliveredAt: null });
  });

  it('a late chat_open success after the open timeout leaves the conversation failed', async () => {
    const input = opened(f);
    const payload = await seedOpening(f, input);
    await runEndpointChatRetentionOnce(new Date(Date.now() + 3 * 60_000), async () => {});
    expect(await conv(input.conversationId)).toMatchObject({ status: 'failed', errorCode: 'open_timeout' });
    await asOrg(f.orgA, f.partnerId, () => handleChatOpenResult({
      command: { payload } as never, commandId: randomUUID(), resolvedDeviceId: f.devA,
      result: { status: 'completed' }, stdout: '{}',
    } as never));
    expect(await conv(input.conversationId)).toMatchObject({ status: 'failed', errorCode: 'open_timeout' });
  });

  it('a user reply resets the idle timer, so an active chat is never expired', async () => {
    const id = await openAndConfirm(f, auth);
    await sys(() => db.update(endpointConversations).set({ lastActivityAt: new Date(Date.now() - 31 * 60_000) }).where(eq(endpointConversations.id, id)));
    expect(await asOrg(f.orgA, f.partnerId, () => recordChatReply(
      { deviceId: f.devA, conversationId: id, clientNonce: randomUUID(), body: 'still here', session: { username: 'alice' } },
      async () => ({ allowed: true, retryAfterSeconds: 0 }),
      async () => true,
    ))).toEqual({ kind: 'accepted', duplicate: false });
    const swept = await runEndpointChatRetentionOnce(new Date(), async () => {});
    expect(swept.idleExpired).toBe(0);
    expect(await conv(id)).toMatchObject({ status: 'open' });
  });

  it('user replies stop when the rollout flag is switched off, and a duplicate reply costs no budget', async () => {
    const id = await openAndConfirm(f, auth);
    const nonce = randomUUID();
    let limitCalls = 0;
    const limit = async () => { limitCalls += 1; return { allowed: true, retryAfterSeconds: 0 }; };
    const reply = (enabled: boolean, clientNonce = nonce) => asOrg(f.orgA, f.partnerId, () => recordChatReply(
      { deviceId: f.devA, conversationId: id, clientNonce, body: 'hi', session: { username: 'alice' } }, limit, async () => enabled,
    ));
    expect(await reply(true)).toEqual({ kind: 'accepted', duplicate: false });
    expect(await reply(true)).toEqual({ kind: 'accepted', duplicate: true });
    expect(limitCalls).toBe(1);
    expect(await reply(false, randomUUID())).toEqual({ kind: 'replies_disabled' });
  });

  it('close reports whether the agent was told', async () => {
    const id = await openAndConfirm(f, auth);
    const offline = fakeDeps({ dispatch: async () => ({ error: 'Device is offline' }) });
    expect(await asOrg(f.orgA, f.partnerId, () => closeEndpointChat({ auth, deps: offline.deps }, id)))
      .toMatchObject({ ok: true, alreadyClosed: false, agentNotified: false });
  });

  it('the fixture agent still runs chat commands', () => {
    expect(agentSupportsEndpointChat(LEGACY_CHAT_AGENT_VERSION)).toBe(true);
  });

  it('a technician message to a device that upgraded past chat closes the chat and answers agent_unsupported', async () => {
    const id = await openAndConfirm(f, auth);
    await getTestDb().execute(sql`UPDATE devices SET agent_version = ${ENDPOINT_CHAT_RETIRED_AGENT_VERSION} WHERE id = ${f.devA}::uuid`);
    const { deps, dispatched } = fakeDeps();
    const out = await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: randomUUID(), body: 'Still there?' }));
    expect(out).toMatchObject({
      ok: false, status: 409, body: { error: 'agent_unsupported', conversation: { id, status: 'closed', closeReason: 'agent' } },
    });
    expect(dispatched).toHaveLength(0);
    expect(await conv(id)).toMatchObject({ status: 'closed', closeReason: 'agent', closedBy: f.userId });
    expect((await msgs(id)).map((m) => m.direction)).toEqual(['to_user']);
    // The chat stays closed: a further message is conversation_not_open and still dispatches nothing.
    expect(await asOrg(f.orgA, f.partnerId, () => sendEndpointChatMessage({ auth, deps }, id, { messageId: randomUUID(), body: 'Hello?' })))
      .toMatchObject({ ok: false, status: 409, body: { error: 'conversation_not_open' } });
    expect(dispatched).toHaveLength(0);
  });
});
