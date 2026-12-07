import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getRedis } from '../redis';
import { helperRequestRoutes } from '../../routes/helper/requests';
import { getAssistRequestThread } from './thread';

const { get, execute, head, detail } = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<string | null>>(),
  execute: vi.fn<(_query: unknown) => Promise<unknown[]>>(),
  head: vi.fn<typeof import('./access').resolveOwnedRequestHead>(),
  detail: vi.fn<typeof import('./list').getOwnedRequestDetail>(),
}));

vi.mock('../redis', async original => ({
  ...await original<typeof import('../redis')>(), getRedis: vi.fn(),
}));
vi.mock('../../db', async original => ({
  ...await original<typeof import('../../db')>(), db: { execute },
  withDbAccessContext: <T>(_scope: unknown, read: () => Promise<T>) => inHelper(read),
}));
vi.mock('./access', async original => ({ ...await original<typeof import('./access')>(), resolveOwnedRequestHead: head }));
vi.mock('./list', () => ({ getOwnedRequestDetail: detail }));

const device = { id: 'device', agentId: 'agent', orgId: 'org', ownershipEpoch: 1 };
const principal = { principalKey: 'owner', principalKind: 'windows_sid' as const, displayUsername: null };
const ticketId = 'ticket';
const request = { id: crypto.randomUUID(), number: 'TK-42', subject: 'Help', state: 'open' as const,
  createdAt: '2026-12-01', lastActivityAt: '2026-12-01', lastReplyBy: null, lastReplyAt: null,
  activitySeq: '10', unread: true };
let inTransaction = false;
async function inHelper<T>(read: () => Promise<T>) {
  inTransaction = true;
  try { return await read(); } finally { inTransaction = false; }
}
const view = (since?: string) => getAssistRequestThread(device, principal, request.id, since, inHelper);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getRedis).mockReturnValue({ get } as unknown as ReturnType<typeof getRedis>);
  head.mockResolvedValue(request.id);
  detail.mockResolvedValue({ ...request, ticketId });
  execute.mockResolvedValue([{ id: 'reply', from: 'staff', authorName: 'Pat', body: 'Hello',
    attachments: [], createdAt: '2026-12-01' }]);
});

it('the thread reports live while present and null after leave', async () => {
  head.mockImplementation(async () => {
    expect(inTransaction).toBe(true);
    return request.id;
  });
  get.mockImplementationOnce(async key => {
    expect(inTransaction).toBe(false);
    expect(key).toBe('assist:presence:ticket');
    return JSON.stringify({ userId: 'tech', name: 'Pat' });
  }).mockResolvedValue(null);
  const joined = await view();
  expect(joined).toMatchObject({ request, live: { name: 'Pat' }, truncated: false });
  expect(joined!.request).not.toHaveProperty('ticketId');
  expect(await view()).toEqual({ ...joined, live: null });
  expect(await view(joined!.cursor)).toEqual({ ...joined, live: null, messages: [] });
  expect(get).toHaveBeenCalledTimes(3);
});

it('shows bounded staff names on replies with control and bidi characters removed', async () => {
  const name = 'Pat' + 'é'.repeat(117);
  execute.mockResolvedValue([{ id: 'reply', from: 'staff', authorName: 'Pa\u202Et\u0003' + 'é'.repeat(140),
    body: 'Reply', attachments: [], createdAt: '2026-12-01' }]);
  expect((await view())?.messages[0]?.authorName).toBe(name);
});

it('preserves an unnamed reply for the localized thread label', async () => {
  execute.mockResolvedValue([{ id: 'reply', from: 'staff', authorName: null, body: 'Reply',
    attachments: [], createdAt: '2026-12-01' }]);
  expect((await view())?.messages[0]?.authorName).toBeNull();
});

it.each(['Microsoft Support', 'P\u0430t', '\u202e'])('serves a staff reply with a refused or empty display name as unnamed (%#)', async authorName => {
  execute.mockResolvedValue([{ id: 'reply', from: 'staff', authorName, body: 'Reply',
    attachments: [], createdAt: '2026-12-01' }]);
  expect((await view())?.messages[0]?.authorName).toBeNull();
});

it('reads presence only for an owned head with a visible ticket', async () => {
  head.mockResolvedValueOnce(null);
  expect(await view()).toBeNull();
  detail.mockResolvedValueOnce(null);
  expect(await view()).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

describe('GET /helper/requests/:id', () => {
  beforeEach(({ onTestFinished }) => {
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.mocked(getRedis).mockReturnValueOnce(null); // The view budget uses its local counter.
  });

  const app = new Hono().use('*', async (c, next) => {
    c.set('helperDevice', { ...device, serviceManagementMode: 'native' } as never);
    c.set('helperPrincipal', { ...principal, id: crypto.randomUUID() });
    c.set('helperSettings', { showRequestSupport: true } as never);
    c.set('auth', { helperDevicePartnerId: 'partner' } as never);
    await next();
  }).route('/api/v1/helper/requests', helperRequestRoutes);

  it('serves the owned head and its ticket presence when the person opens a folded request', async () => {
    const foldedId = crypto.randomUUID();
    get.mockResolvedValueOnce(JSON.stringify({ userId: 'tech', name: 'Pat' }));
    const response = await app.request('/api/v1/helper/requests/' + foldedId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      request: { id: request.id }, messages: [{ body: 'Hello' }], live: { name: 'Pat' },
    });
    expect(head).toHaveBeenCalledWith(expect.objectContaining(device), expect.objectContaining(principal), foldedId);
    expect(detail).toHaveBeenCalledWith(expect.objectContaining(device), expect.objectContaining(principal), request.id);
    expect(get).toHaveBeenCalledExactlyOnceWith('assist:presence:' + ticketId);
  });

  it('serves the owned thread with live null when the presence store is unavailable', async () => {
    get.mockRejectedValueOnce(new Error('Store unavailable'));
    const response = await app.request('/api/v1/helper/requests/' + request.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ live: null, request, messages: [{ body: 'Hello' }] });
    expect(get).toHaveBeenCalledExactlyOnceWith('assist:presence:ticket');
  });

  it('shows an unnamed live technician in the thread', async () => {
    get.mockResolvedValueOnce(JSON.stringify({ userId: 'tech', name: '' }));
    const response = await app.request('/api/v1/helper/requests/' + request.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ live: { name: '' } });
  });
});
