import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// A routing rule or escalation step may name only channels the writer can see
// and the rule owner can use. Channel ids a rule already holds stay valid on
// an edit, so an org writer can keep a channel an MSP technician set.

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PARTNER = '33333333-3333-4333-8333-333333333333';
const RULE_ID = '44444444-4444-4444-8444-444444444444';
const OWN_CHANNEL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_CHANNEL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_ORG_CHANNEL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const CHANNELS: Record<string, { id: string; orgId: string | null; partnerId: string | null }> = {
  [OWN_CHANNEL]: { id: OWN_CHANNEL, orgId: ORG, partnerId: null },
  [PARTNER_CHANNEL]: { id: PARTNER_CHANNEL, orgId: null, partnerId: PARTNER },
  [OTHER_ORG_CHANNEL]: { id: OTHER_ORG_CHANNEL, orgId: OTHER_ORG, partnerId: null },
};

const state = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  requestedChannelIds: [] as string[],
  existingRule: null as Record<string, unknown> | null,
  existingDefault: null as Record<string, unknown> | null,
  inserted: [] as Array<Record<string, unknown>>,
  updated: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/auth')>()),
  requireScope: () => async (c: any, next: any) => { c.set('auth', state.auth); await next(); },
  requirePermission: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next(),
}));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/delivery/railContracts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/delivery/railContracts')>()),
  getRoutingRuleWithAccess: vi.fn(async () => state.existingRule),
  canAccessRoutingSites: vi.fn(async () => true),
}));
vi.mock('../../db', async () => {
  const schema = await import('../../db/schema');
  const rowsFor = (table: unknown): unknown[] => {
    if (table === schema.notificationChannels) {
      return state.requestedChannelIds.flatMap((id) => (CHANNELS[id] ? [CHANNELS[id]] : []));
    }
    if (table === schema.organizations) return [{ id: ORG, partnerId: PARTNER }, { id: OTHER_ORG, partnerId: 'other-partner' }];
    if (table === schema.notificationRoutingRules) return state.existingDefault ? [state.existingDefault] : [];
    return [];
  };
  const select = () => {
    let table: unknown;
    const chain: any = {
      from: (t: unknown) => { table = t; return chain; },
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(rowsFor(table)),
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(rowsFor(table)).then(resolve, reject),
    };
    return chain;
  };
  const insert = () => ({
    values: (v: Record<string, unknown>) => {
      state.inserted.push(v);
      return { returning: async () => [{ id: 'new-row', ...v }] };
    },
  });
  const update = () => ({
    set: (v: Record<string, unknown>) => {
      state.updated.push(v);
      return { where: () => ({ returning: async () => [{ id: RULE_ID, ...v }] }) };
    },
  });
  const execute = async () => [];
  return { db: { select: vi.fn(select), insert: vi.fn(insert), update: vi.fn(update), execute: vi.fn(execute) } };
});

import { routingRoutes } from './routing';
import { policiesRoutes } from './policies';

function app() {
  const hono = new Hono();
  hono.route('/alerts', routingRoutes);
  hono.route('/alerts', policiesRoutes);
  return hono;
}

function send(method: string, path: string, body: unknown, channelIds: string[]) {
  state.requestedChannelIds = channelIds;
  return app().request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

const orgWriter = () => ({
  scope: 'organization', orgId: ORG, partnerId: PARTNER, accessibleOrgIds: [ORG],
  canAccessOrg: (id: string) => id === ORG, user: { id: 'u-1', email: 'u@example.test' },
});
const partnerWriter = () => ({
  scope: 'partner', orgId: null, partnerId: PARTNER, partnerOrgAccess: 'all', accessibleOrgIds: [ORG],
  canAccessOrg: (id: string) => id === ORG, user: { id: 'u-2', email: 'p@example.test' },
});

const rule = (channelIds: string[]) => ({ name: 'Critical', priority: 1, conditions: {}, channelIds });

describe('routing and escalation writers check the channels they store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.auth = orgWriter();
    state.existingRule = null;
    state.existingDefault = null;
    state.inserted.length = 0;
    state.updated.length = 0;
  });

  it("refuses an org writer naming its partner's partner-wide channel on a new routing rule", async () => {
    const res = await send('POST', '/alerts/routing-rules', rule([PARTNER_CHANNEL]), [PARTNER_CHANNEL]);
    expect(res.status).toBe(400);
    expect(state.inserted).toHaveLength(0);
  });

  it("refuses another organization's channel on a new routing rule", async () => {
    const res = await send('POST', '/alerts/routing-rules', rule([OTHER_ORG_CHANNEL]), [OTHER_ORG_CHANNEL]);
    expect(res.status).toBe(400);
    expect(state.inserted).toHaveLength(0);
  });

  it('refuses an unknown channel id', async () => {
    const res = await send('POST', '/alerts/routing-rules', rule(['dddddddd-dddd-4ddd-8ddd-dddddddddddd']), ['dddddddd-dddd-4ddd-8ddd-dddddddddddd']);
    expect(res.status).toBe(400);
  });

  it("accepts the org's own channel", async () => {
    const res = await send('POST', '/alerts/routing-rules', rule([OWN_CHANNEL]), [OWN_CHANNEL]);
    expect(res.status).toBe(201);
    expect(state.inserted).toHaveLength(1);
  });

  it("accepts the partner's partner-wide channel from the partner's own writer", async () => {
    state.auth = partnerWriter();
    const res = await send('POST', `/alerts/routing-rules?orgId=${ORG}`, rule([PARTNER_CHANNEL]), [PARTNER_CHANNEL]);
    expect(res.status).toBe(201);
  });

  it('lets an org writer keep a channel the rule already holds, and refuses a new hidden one', async () => {
    state.existingRule = { id: RULE_ID, orgId: ORG, partnerId: null, name: 'Critical', isDefault: false, conditions: {}, channelIds: [PARTNER_CHANNEL] };
    const keep = await send('PATCH', `/alerts/routing-rules/${RULE_ID}`, { channelIds: [PARTNER_CHANNEL, OWN_CHANNEL] }, [OWN_CHANNEL]);
    expect(keep.status).toBe(200);

    state.existingRule = { ...state.existingRule, channelIds: [OWN_CHANNEL] };
    state.updated.length = 0;
    const add = await send('PATCH', `/alerts/routing-rules/${RULE_ID}`, { channelIds: [OWN_CHANNEL, PARTNER_CHANNEL] }, [PARTNER_CHANNEL]);
    expect(add.status).toBe(400);
    expect(state.updated).toHaveLength(0);
  });

  it('checks the Everything else row the same way', async () => {
    const refused = await send('PUT', '/alerts/routing-rules/default', { channelIds: [PARTNER_CHANNEL] }, [PARTNER_CHANNEL]);
    expect(refused.status).toBe(400);
    expect(state.inserted).toHaveLength(0);

    state.existingDefault = { id: 'default-row', orgId: ORG, partnerId: null, isDefault: true, channelIds: [PARTNER_CHANNEL] };
    const kept = await send('PUT', '/alerts/routing-rules/default', { channelIds: [PARTNER_CHANNEL] }, []);
    expect(kept.status).toBe(200);
  });

  it('refuses a hidden channel in an escalation step and accepts an own one', async () => {
    const step = (channelId: string) => ({ name: 'Escalate', steps: [{ delayMinutes: 5, channelIds: [channelId], userIds: [] }] });
    const refused = await send('POST', '/alerts/policies', step(PARTNER_CHANNEL), [PARTNER_CHANNEL]);
    expect(refused.status).toBe(400);
    expect(state.inserted).toHaveLength(0);

    const accepted = await send('POST', '/alerts/policies', step(OWN_CHANNEL), [OWN_CHANNEL]);
    expect(accepted.status).toBe(201);
  });
});
