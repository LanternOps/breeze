import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The real openEndpointChat / sendEndpointChatMessage with only the edges
 * faked (DB device read, chat store, caller-scoped reads, injected deps).
 * Pins how the sender identity from brandingSnapshot reaches the dispatched
 * payload and how retirement precedes branding on open (#10190 W04, decision 2).
 */
const CONV = '11111111-1111-4111-8111-111111111111';
const DEV = '22222222-2222-4222-8222-222222222222';
const MSG = '33333333-3333-4333-8333-333333333333';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const GENERIC = 'Your IT support team';

const h = vi.hoisted(() => ({
  device: null as Record<string, unknown> | null,
  siteAllowed: true,
  insertOpening: vi.fn(),
  insertTech: vi.fn(),
  findTech: vi.fn(),
  findConversation: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => (h.device ? [h.device] : []) }) }),
    }),
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
}));
vi.mock('./chatStore', () => ({
  attachOpenCommand: vi.fn(async () => {}),
  closeLiveConversation: vi.fn(),
  conversationMessageCounts: vi.fn(),
  findTechMessage: (...a: unknown[]) => h.findTech(...a),
  insertOpeningConversation: (...a: unknown[]) => h.insertOpening(...a),
  insertTechMessage: (...a: unknown[]) => h.insertTech(...a),
  markOpenFailed: vi.fn(async () => {}),
  setMessageCommand: vi.fn(async () => {}),
  setMessageError: vi.fn(async () => null),
}));
vi.mock('./chatReads', () => ({
  chatSiteAllowed: () => h.siteAllowed,
  conversationView: (row: Record<string, unknown>) => ({ id: row.id, status: row.status }),
  findConversationForCaller: (...a: unknown[]) => h.findConversation(...a),
  messageView: (row: Record<string, unknown>) => ({ id: row.id }),
  readConversationMessages: vi.fn(async () => []),
}));

import { defaultChatDeps, openEndpointChat, sendEndpointChatMessage, type ChatDeps } from './chat';
import { resolveMessageBranding } from './brandingSnapshot';
import { closeLiveConversation, markOpenFailed, setMessageError } from './chatStore';

const now = new Date('2026-10-27T12:00:00Z');
const conversationRow = { id: CONV, orgId: ORG, deviceId: DEV, status: 'opening', allowUserReply: true, openedBy: 'u1' };
const messageRow = { id: MSG, conversationId: CONV, body: 'hi', createdAt: now, commandId: null, errorCode: null, deliveredAt: null };

const genericBrand = { partnerId: PARTNER, senderIdentity: 'generic' as const, branding: { companyName: GENERIC, displayName: GENERIC, accent: '#112233' } };
const partnerBrand = { partnerId: PARTNER, senderIdentity: 'partner' as const, branding: { companyName: 'Example IT', displayName: 'Example IT', accent: '#112233' } };

function deps(over: Partial<ChatDeps> = {}): Partial<ChatDeps> & { dispatch: ReturnType<typeof vi.fn> } {
  const dispatch = vi.fn(async () => ({ command: { id: 'cmd-1', status: 'sent' } }));
  return {
    dispatch,
    chatSettings: async () => ({ enabled: true, allowUserReply: true }),
    branding: async () => genericBrand,
    messageLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }),
    now: () => now,
    ...over,
  } as Partial<ChatDeps> & { dispatch: ReturnType<typeof vi.fn> };
}

const caller = (d: Partial<ChatDeps>) => ({
  auth: { user: { id: 'u1', email: 'tech@example.test', name: 'Sam' }, orgCondition: () => undefined } as never,
  deps: d,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.device = { id: DEV, orgId: ORG, siteId: 'site-1', osType: 'windows', agentVersion: '0.132.9', status: 'online' };
  h.siteAllowed = true;
  h.findConversation.mockResolvedValue(null);
  h.insertOpening.mockResolvedValue({ kind: 'created', conversation: conversationRow, message: messageRow });
  h.findTech.mockResolvedValue(undefined);
  h.insertTech.mockResolvedValue({ kind: 'created', message: messageRow });
});

describe('endpoint chat agent upgrades', () => {
  beforeEach(() => {
    h.findConversation.mockResolvedValue({ conversation: { ...conversationRow, status: 'open' }, openedByName: 'Sam' });
  });

  it('a message to a retired agent closes the chat', async () => {
    h.device = { ...h.device, agentVersion: '0.133.0' };
    vi.mocked(closeLiveConversation).mockResolvedValueOnce({ ...conversationRow, status: 'closed' } as never);
    const messageLimit = vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 }));
    const d = deps({ messageLimit });
    const result = await sendEndpointChatMessage(caller(d), CONV, { messageId: MSG, body: 'hi' });
    expect(result).toMatchObject({
      ok: false, status: 409, body: { error: 'agent_unsupported', conversation: { id: CONV, status: 'closed' } },
    });
    expect(closeLiveConversation).toHaveBeenCalledWith({ conversationId: CONV, reason: 'agent', closedBy: 'u1' });
    expect(messageLimit).not.toHaveBeenCalled();
    expect(h.insertTech).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('still sends to a device on 0.132.x', async () => {
    const d = deps();
    const result = await sendEndpointChatMessage(caller(d), CONV, { messageId: MSG, body: 'hi' });
    expect(result).toMatchObject({ ok: true, status: 201 });
    expect(h.insertTech).toHaveBeenCalledTimes(1);
    expect(d.dispatch.mock.calls[0]?.slice(0, 2)).toEqual([DEV, 'chat_message']);
    expect(closeLiveConversation).not.toHaveBeenCalled();
  });

  it('answers device_not_found if the device is no longer visible', async () => {
    h.device = null;
    const d = deps();
    const result = await sendEndpointChatMessage(caller(d), CONV, { messageId: MSG, body: 'hi' });
    expect(result).toMatchObject({ ok: false, status: 404, body: { error: 'device_not_found' } });
    expect(closeLiveConversation).not.toHaveBeenCalled();
    expect(h.insertTech).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
  });
});

describe('endpoint chat sender identity (#10190 W04)', () => {
  it('the default branding dep is resolveMessageBranding (whose warn line covers every chat send)', () => {
    expect(defaultChatDeps.branding).toBe(resolveMessageBranding);
  });

  it('refuses new chats before generic sender dispatch', async () => {
    const d = deps();
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
    expect(h.insertOpening).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(markOpenFailed).not.toHaveBeenCalled();
  });

  it('refuses new chats under the partner name', async () => {
    const d = deps({ branding: async () => partnerBrand });
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
    expect(h.insertOpening).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(markOpenFailed).not.toHaveBeenCalled();
  });

  it('refuses new chats before resolving a missing partner', async () => {
    const d = deps({ branding: async () => null });
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
    expect(h.insertOpening).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(markOpenFailed).not.toHaveBeenCalled();
  });

  it('replays the original open before retirement without dispatching again', async () => {
    h.findConversation.mockResolvedValue({ conversation: conversationRow, openedByName: 'Sam' });
    const d = deps();
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' });
    expect(outcome).toMatchObject({ ok: true, status: 200, replay: true, conversation: { id: CONV } });
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('a follow-up chat message goes out under the generic sender (no audit row on this route; the warn line records it)', async () => {
    h.findConversation.mockResolvedValue({ conversation: { ...conversationRow, status: 'open' }, openedByName: 'Sam' });
    const d = deps();
    const outcome = await sendEndpointChatMessage(caller(d), CONV, { messageId: MSG, body: 'hi' } as never);
    expect(outcome).toMatchObject({ ok: true, status: 201 });
    const [, type, payload] = d.dispatch.mock.calls[0]!;
    expect(type).toBe('chat_message');
    expect(payload.branding).toEqual({ companyName: GENERIC, displayName: GENERIC, accent: '#112233' });
  });
});

describe('endpoint chat when the device\'s organization or partner is not active', () => {
  const refused = {
    error: 'This device belongs to an organization or partner that is not active; it can only receive removal and stop commands',
    refusal: 'tenant_inactive',
  };

  it('refuses new chats before tenant eligibility dispatch', async () => {
    const d = deps({ dispatch: vi.fn(async () => refused) as never });
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
    expect(h.insertOpening).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(markOpenFailed).not.toHaveBeenCalled();
  });

  it('message answers 409 queue_failed with code TENANT_INACTIVE and records queue_failed on the message', async () => {
    h.findConversation.mockResolvedValue({ conversation: { ...conversationRow, status: 'open' }, openedByName: 'Sam' });
    const d = deps({ dispatch: vi.fn(async () => refused) as never });
    const outcome = await sendEndpointChatMessage(caller(d), CONV, { messageId: MSG, body: 'hi' } as never);
    expect(outcome).toMatchObject({ ok: false, status: 409, body: { error: 'queue_failed', code: 'TENANT_INACTIVE', message: { id: MSG } } });
    expect(setMessageError).toHaveBeenCalledWith(MSG, 'queue_failed');
  });

  it('open still answers device_not_found, not 409, for a device outside the caller\'s organizations', async () => {
    h.device = null;
    const d = deps({ dispatch: vi.fn(async () => refused) as never });
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 404, body: { error: 'device_not_found' } });
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(h.insertOpening).not.toHaveBeenCalled();
  });

  it('open still answers device_not_found, not 409, for a device on a site the caller cannot reach', async () => {
    h.siteAllowed = false;
    const d = deps({ dispatch: vi.fn(async () => refused) as never });
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 404, body: { error: 'device_not_found' } });
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(h.insertOpening).not.toHaveBeenCalled();
  });

  it('message still answers not_found, not 409, for a conversation the caller cannot see', async () => {
    h.findConversation.mockResolvedValue(null);
    const d = deps({ dispatch: vi.fn(async () => refused) as never });
    const outcome = await sendEndpointChatMessage(caller(d), CONV, { messageId: MSG, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 404, body: { error: 'not_found' } });
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(h.insertTech).not.toHaveBeenCalled();
  });

  it('refuses new chats before any other queue failure', async () => {
    const d = deps({ dispatch: vi.fn(async () => ({ error: 'Failed to create command' })) as never });
    const outcome = await openEndpointChat(caller(d), { conversationId: CONV, deviceId: DEV, body: 'hi' } as never);
    expect(outcome).toEqual({ ok: false, status: 409, body: { error: 'chat_retired' } });
    expect(h.insertOpening).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(markOpenFailed).not.toHaveBeenCalled();
  });
});
