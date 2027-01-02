import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Unit tests for partner-wide gating (#2130) on
// apps/api/src/routes/alerts/channels.ts. getNotificationChannelWithOrgCheck
// (./helpers) is dual-axis and deliberately left UNMOCKED so a partner-scope
// caller on the matching partner can LOAD a partner-wide row (orgId NULL,
// partnerId set) via the real logic; the 403 on PUT/DELETE comes from the
// canManagePartnerWidePolicies gate in the route itself, not from the lookup.
// partnerWideAccess.ts is a dependency-free leaf and intentionally NOT mocked
// (per CLAUDE.md / the repo's app-layer-gate testing convention).

const { authRef, insertedRef, insertedConfigRef, existingRowRef, updateSetRef, configTableMarker, routingRulesMarker, routingUpdateRef, policiesMarker, orgsMarker } = vi.hoisted(() => ({
  authRef: {
    current: {
      scope: 'organization' as string,
      user: { id: 'u-1', name: 'Org User', email: 'user@org.example' },
      partnerId: null as string | null,
      partnerOrgAccess: undefined as 'all' | 'selected' | 'none' | undefined,
      orgId: 'org-1' as string | null,
      accessibleOrgIds: null as string[] | null,
      canAccessOrg: (_id: string) => true as boolean,
      orgCondition: (_column: unknown) => undefined as unknown,
    },
  },
  insertedRef: { current: undefined as Record<string, unknown> | undefined },
  // notification_channel_configs (#6379) writes land here, separately from
  // the notificationChannels row above — writeNotificationChannelConfig does
  // its own db.insert(notificationChannelConfigs).values({channelId, config}).
  insertedConfigRef: { current: undefined as Record<string, unknown> | undefined },
  existingRowRef: { current: undefined as Record<string, unknown> | undefined },
  updateSetRef: { current: undefined as Record<string, unknown> | undefined },
  // Identity marker so the shared db mock can tell `db.insert(notificationChannels)`
  // apart from `db.insert(notificationChannelConfigs)`.
  configTableMarker: { __table: 'notification_channel_configs' },
  // #12002: DELETE strips the channel id from notification_routing_rules.
  routingRulesMarker: {
    __table: 'notification_routing_rules',
    id: { name: 'id' },
    orgId: { name: 'org_id' },
    partnerId: { name: 'partner_id' },
    channelIds: { name: 'channel_ids' },
    name: { name: 'name' },
    isDefault: { name: 'is_default' },
  },
  // The escalation policies and organizations that the delete preview reads beside the rules.
  policiesMarker: { __table: 'escalation_policies', rows: [] as { id: string; name: string; orgId: string | null; partnerId: string | null }[] },
  orgsMarker: { __table: 'organizations', id: { name: 'id' }, name: { name: 'name' }, partnerId: { name: 'partner_id' } },
  routingUpdateRef: {
    set: undefined as Record<string, unknown> | undefined,
    where: undefined as unknown,
    rows: [] as { id: string }[],
    selectRows: [] as { id: string; name: string; isDefault: boolean; orgId?: string | null; channelIds: string[] }[],
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn(async (_c: any, next: any) => next()),
  requireScope: () => async (c: any, next: any) => {
    if (!authRef.current) return c.json({ error: 'Not authenticated' }, 401);
    c.set('auth', authRef.current);
    await next();
  },
  // RBAC (ALERTS_WRITE) is covered elsewhere; always granted here so the
  // partner-wide capability gate is what's under test.
  requirePermission: () => async (c: any, next: any) => {
    c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
    await next();
  },
  requireMfa: () => async (_c: any, next: any) => next(),
  // Referenced (unused) by ./helpers' import of siteAccessCheck; not invoked
  // by any path these tests exercise.
  siteAccessCheck: () => () => true,
  // The test route is self-managed (#1105 / BREEZE-A) and builds its own DB
  // context from auth via dbAccessContextFromAuth; stub it to pass the auth
  // straight through to the (also-stubbed) withDbAccessContext.
  dbAccessContextFromAuth: (auth: any) => auth,
  withAuthDbAccessContext: (_auth: any, fn: () => Promise<unknown>) => fn(),
}));

// Minimal insert/update/select builder — shared across insert/update/select
// because the route issues at most one lookup followed by at most one
// mutation per request (mirrors the routing.writes.test.ts convention).
vi.mock('../../db', () => {
  const builder: any = {
    values: (vals: Record<string, unknown>) => {
      insertedRef.current = vals;
      return builder;
    },
    set: (vals: Record<string, unknown>) => {
      updateSetRef.current = vals;
      return builder;
    },
    from: () => builder,
    where: () => builder,
    // getNotificationChannelWithConfig (services/notificationChannelConfig.ts)
    // chains .leftJoin().orderBy().$dynamic() before the terminal .limit();
    // the GET list route also chains .offset() after .limit().
    leftJoin: () => builder,
    orderBy: () => builder,
    offset: () => builder,
    $dynamic: () => builder,
    limit: () => Promise.resolve(existingRowRef.current ? [existingRowRef.current] : []),
    returning: () => {
      if (insertedRef.current) {
        return Promise.resolve([{
          id: 'new-channel',
          createdAt: new Date('2026-07-01T00:00:00Z'),
          updatedAt: new Date('2026-07-01T00:00:00Z'),
          lastTestedAt: null,
          lastTestStatus: null,
          throttleMaxPerWindow: null,
          throttleWindowSeconds: 3600,
          ...insertedRef.current,
        }]);
      }
      return Promise.resolve([{ ...(existingRowRef.current ?? {}), ...(updateSetRef.current ?? {}) }]);
    },
  };
  // notification_channel_configs (#6379): a channel/config row commit
  // together inside db.transaction, so db.insert(notificationChannelConfigs)
  // must be distinguishable from db.insert(notificationChannels) — the
  // config write never carries the channel's own fields.
  const configBuilder: any = {
    values: (vals: Record<string, unknown>) => {
      insertedConfigRef.current = vals;
      return configBuilder;
    },
    onConflictDoUpdate: () => Promise.resolve(undefined),
  };
  const routingBuilder: any = {
    set: (vals: Record<string, unknown>) => { routingUpdateRef.set = vals; return routingBuilder; },
    where: (cond: unknown) => { routingUpdateRef.where = cond; return routingBuilder; },
    returning: () => Promise.resolve(routingUpdateRef.rows),
  };
  const dbMock: any = {
    insert: (table: unknown) => (table === configTableMarker ? configBuilder : builder),
    update: (table: unknown) => (table === routingRulesMarker ? routingBuilder : builder),
    delete: () => ({ where: () => Promise.resolve(undefined) }),
    select: () => ({
      ...builder,
      from: (table: unknown) => (table === policiesMarker
        ? { where: () => ({ orderBy: () => Promise.resolve(policiesMarker.rows) }) }
        : table === orgsMarker
        ? { where: () => Object.assign(Promise.resolve([{ id: 'org-1', name: 'Northwind' }]), { limit: () => Promise.resolve([{ partnerId: '99999999-9999-4999-8999-999999999999' }]) }) }
        : table === routingRulesMarker
        ? { where: (cond: unknown) => { routingUpdateRef.where = cond; return Promise.resolve(routingUpdateRef.selectRows); } }
        : builder),
    }),
    // Tests run the callback synchronously against the same mock — there is
    // no real pool/connection here for tx to isolate.
    transaction: (fn: (tx: unknown) => unknown) => fn(dbMock),
  };
  return {
    db: dbMock,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withDbAccessContext: (_ctx: unknown, fn: () => unknown) => fn(),
  };
});

vi.mock('../../db/schema', () => ({
  notificationChannels: {
    id: { name: 'id' },
    orgId: { name: 'org_id' },
    partnerId: { name: 'partner_id' },
    type: { name: 'type' },
    name: { name: 'name' },
    enabled: { name: 'enabled' },
    config: { name: 'config' },
    updatedAt: { name: 'updated_at' },
    createdAt: { name: 'created_at' },
  },
  notificationChannelConfigs: configTableMarker,
  notificationRoutingRules: routingRulesMarker,
  organizations: orgsMarker,
  partners: { id: { name: 'id' }, settings: { name: 'settings' } },
  // Referenced (unused) by ./helpers' unrelated exports; not exercised here.
  alertRules: {},
  alertTemplates: {},
  alerts: {},
  devices: {},
  escalationPolicies: policiesMarker,
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

// Bypass real crypto — these tests exercise partner-wide gating, not the
// secrets pipeline (already covered by aiToolsAlerts.channelSecrets.test.ts
// and the notificationChannelSecrets suite).
vi.mock('../../services/notificationChannelSecrets', () => ({
  encryptNotificationChannelConfig: vi.fn((_type: string, config: unknown, existing?: unknown) => ({
    ...(existing && typeof existing === 'object' ? existing : {}),
    ...(config && typeof config === 'object' ? config : {}),
  })),
  decryptNotificationChannelConfig: vi.fn((_type: string, config: unknown) => config),
  redactNotificationChannelConfig: vi.fn((_type: string, config: unknown) => config),
  isMaskedIntegrationSecret: vi.fn((value: unknown) => typeof value === 'string' && /^\*+$/.test(value)),
  // Named export must exist or the route's import fails at module load. The
  // real scrubbing behaviour is covered by notificationChannelSecrets.test.ts
  // and the persist wiring by channels.testOutcomePersist.test.ts (#3697).
  scrubChannelTestError: vi.fn((_type: string, _config: unknown, message: unknown) =>
    typeof message === 'string' ? message : null
  ),
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import { eq, type SQL } from 'drizzle-orm';
import { channelsRoutes } from './channels';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../../services/partnerWideAccess';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { writeRouteAudit } from '../../services/auditEvents';

function makeApp() {
  const app = new Hono();
  app.route('/alerts', channelsRoutes);
  return app;
}

const CHANNEL_ID = '5d4c3b2a-1111-4222-8333-444455556666';
const PARTNER_ID = '99999999-9999-4999-8999-999999999999';

function setPartnerAuth(partnerOrgAccess: 'all' | 'selected' | 'none') {
  authRef.current = {
    scope: 'partner',
    user: { id: 'u-1', name: 'Partner Admin', email: 'admin@msp.example' },
    partnerId: PARTNER_ID,
    partnerOrgAccess,
    orgId: null,
    accessibleOrgIds: ['org-1'],
    canAccessOrg: () => true,
    orgCondition: (column: unknown) => eq(column as never, 'org-1'),
  } as typeof authRef.current;
}

const PARTNER_WIDE_CHANNEL = {
  id: CHANNEL_ID,
  orgId: null,
  partnerId: PARTNER_ID,
  name: 'Fleet Webhook',
  type: 'webhook',
  config: { url: 'https://hooks.example.com/x', method: 'POST' },
  enabled: true,
  throttleMaxPerWindow: null,
  throttleWindowSeconds: 3600,
  lastTestedAt: null,
  lastTestStatus: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

describe('notification channels — partner-wide gating (#2130)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertedRef.current = undefined;
    insertedConfigRef.current = undefined;
    existingRowRef.current = undefined;
    updateSetRef.current = undefined;
    routingUpdateRef.set = undefined;
    routingUpdateRef.where = undefined;
    routingUpdateRef.rows = [];
    routingUpdateRef.selectRows = [];
  });

  describe('PUT /alerts/channels/:id', () => {
    it('does not carry stored webhook authorization to a changed origin', async () => {
      setPartnerAuth('all');
      existingRowRef.current = {
        ...PARTNER_WIDE_CHANNEL,
        config: {
          url: 'https://hooks.example.com/notify',
          method: 'POST',
          authType: 'bearer',
          authToken: 'stored-token',
          headers: { 'X-Custom-Authorization': 'stored-header' },
        },
      };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            url: 'https://attacker.example/notify',
            method: 'POST',
            authType: 'bearer',
          },
        }),
      });

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: expect.stringMatching(/credentials.*re-entered|authorization.*re-entered/i),
      });
      expect(updateSetRef.current).toBeUndefined();
    });

    it('fails closed when assigning the first URL to stored webhook authorization', async () => {
      const secrets = await import('../../services/notificationChannelSecrets');
      setPartnerAuth('all');
      existingRowRef.current = {
        ...PARTNER_WIDE_CHANNEL,
        config: {
          method: 'POST',
          authType: 'bearer',
          authToken: 'stored-token',
          headers: { Authorization: 'stored-header' },
        },
      };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            url: 'https://replacement.example/notify',
            method: 'POST',
            authType: 'bearer',
          },
        }),
      });

      expect(res.status).toBe(400);
      expect(secrets.encryptNotificationChannelConfig).not.toHaveBeenCalled();
      expect(updateSetRef.current).toBeUndefined();
    });

    it('allows a first URL with complete replacement authorization', async () => {
      setPartnerAuth('all');
      existingRowRef.current = {
        ...PARTNER_WIDE_CHANNEL,
        config: {
          method: 'POST',
          authType: 'bearer',
          authToken: 'stored-token',
          headers: { Authorization: 'stored-header' },
        },
      };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            url: 'https://replacement.example/notify',
            method: 'POST',
            authType: 'bearer',
            authToken: 'replacement-token',
            headers: { Authorization: 'replacement-header' },
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(insertedConfigRef.current?.config).toMatchObject({
        url: 'https://replacement.example/notify',
        authToken: 'replacement-token',
        headers: { Authorization: 'replacement-header' },
      });
    });

    it('allows an origin change when stored webhook authorization is explicitly cleared', async () => {
      setPartnerAuth('all');
      existingRowRef.current = {
        ...PARTNER_WIDE_CHANNEL,
        config: {
          url: 'https://hooks.example.com/notify',
          method: 'POST',
          authType: 'bearer',
          authToken: 'stored-token',
          headers: { 'X-Custom-Authorization': 'stored-header' },
        },
      };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            url: 'https://replacement.example/notify',
            method: 'POST',
            authType: 'none',
            authToken: null,
            headers: {},
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(insertedConfigRef.current?.config).toMatchObject({
        url: 'https://replacement.example/notify',
        authType: 'none',
        authToken: null,
        headers: {},
      });
    });

    it('403s a partner-wide channel without the partner-wide capability (orgAccess selected)', async () => {
      setPartnerAuth('selected');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Hijacked' }),
      });

      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
      expect(updateSetRef.current).toBeUndefined();
    });

    it('allows updating a partner-wide channel with full partner org access (orgAccess all)', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed Fleet Webhook' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { name: string };
      expect(body.name).toBe('Renamed Fleet Webhook');
      expect(updateSetRef.current?.name).toBe('Renamed Fleet Webhook');
    });

    it('409s a config update when the channel has no notification_channel_configs row (#6379) instead of dropping masked secrets', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, config: null };
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ config: { url: 'https://hooks.example.com/new', authToken: '********' } }),
        });

        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('Notification channel has no stored configuration');
        expect(updateSetRef.current).toBeUndefined();
        expect(insertedConfigRef.current).toBeUndefined();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('DELETE /alerts/channels/:id', () => {
    it('403s a partner-wide channel without the partner-wide capability (orgAccess none)', async () => {
      setPartnerAuth('none');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
    });

    it('allows deleting a partner-wide channel with full partner org access (orgAccess all)', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);
    });

    it('removes the channel from every routing rule that sends to it and names those rules in the audit (#12002)', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };
      routingUpdateRef.rows = [{ id: 'rule-a' }, { id: 'default-row' }];

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      expect(routingUpdateRef.set).toMatchObject({ updatedAt: expect.any(Date) });
      const dialect = new PgDialect();
      const strip = dialect.sqlToQuery(routingUpdateRef.set!.channelIds as SQL);
      expect(strip.sql).toMatch(/ - \$\d+::text$/);
      expect(strip.params).toContain(CHANNEL_ID);
      // The mocked schema columns are plain objects, so they bind as $n params.
      // A partner's channel: the partner's own rules and those of all its organizations.
      const match = dialect.sqlToQuery(routingUpdateRef.where as SQL);
      expect(match.sql).toBe('(jsonb_exists($1, $2::text) and (($3 is null and $4 = $5) or $6 in (select $7 from $8 where $9 = $10)))');
      expect(match.params).toEqual([
        { name: 'channel_ids' }, CHANNEL_ID,
        { name: 'org_id' }, { name: 'partner_id' }, PARTNER_ID,
        { name: 'org_id' }, { name: 'id' }, expect.anything(), { name: 'partner_id' }, PARTNER_ID,
      ]);
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'notification_channel.delete',
        details: { routingRuleIds: ['rule-a', 'default-row'] },
      }));
    });

    it('leaves partner-wide routing rules alone when the caller lacks full partner org access (#12002)', async () => {
      setPartnerAuth('selected');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, orgId: 'org-1', partnerId: null };
      routingUpdateRef.rows = [{ id: 'org-rule' }];

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      const match = new PgDialect().sqlToQuery(routingUpdateRef.where as SQL);
      expect(match.sql).toBe('(jsonb_exists($1, $2::text) and ($3 is not null and $4 = $5))');
      expect(match.params).toEqual([{ name: 'channel_ids' }, CHANNEL_ID, { name: 'org_id' }, { name: 'org_id' }, 'org-1']);
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: { routingRuleIds: ['org-rule'] },
      }));
    });
  });

  describe('GET /alerts/channels/:id/routing-impact', () => {
    it('lists the rules a delete would empty apart from the rules that only lose the channel, matching exactly the rules the delete edits (#12002)', async () => {
      setPartnerAuth('selected');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, orgId: 'org-1', partnerId: null };
      routingUpdateRef.selectRows = [
        { id: 'only', name: 'Critical to NOC', isDefault: false, orgId: 'org-1', channelIds: [CHANNEL_ID] },
        { id: 'shared', name: 'Disk alerts', isDefault: false, orgId: null, channelIds: ['other', CHANNEL_ID] },
        { id: 'def', name: 'Everything else', isDefault: true, orgId: 'org-1', channelIds: [CHANNEL_ID, CHANNEL_ID] },
      ];
      policiesMarker.rows = [
        { id: 'ep-1', name: 'On-call', orgId: 'org-1', partnerId: null },
        { id: 'ep-2', name: 'Someone else', orgId: null, partnerId: 'another-partner' },
      ];

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}/routing-impact`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: {
        emptied: [
          { id: 'only', name: 'Critical to NOC', isDefault: false, orgId: 'org-1', orgName: 'Northwind' },
          { id: 'def', name: 'Everything else', isDefault: true, orgId: 'org-1', orgName: 'Northwind' },
        ],
        reduced: [{ id: 'shared', name: 'Disk alerts', isDefault: false, orgId: null, orgName: null }],
        // The delete of an organization's channel changes no other rule than these.
        hiddenRules: 0,
        // A policy that the caller may not see is a number.
        escalation: { policies: [{ id: 'ep-1', name: 'On-call', orgId: 'org-1', orgName: 'Northwind' }], hidden: 1 },
      } });
      const preview = new PgDialect().sqlToQuery(routingUpdateRef.where as SQL);

      routingUpdateRef.where = undefined;
      await makeApp().request(`/alerts/channels/${CHANNEL_ID}`, { method: 'DELETE' });
      const deleted = new PgDialect().sqlToQuery(routingUpdateRef.where as SQL);
      expect(preview).toEqual(deleted);
      expect(preview.sql).toBe('(jsonb_exists($1, $2::text) and ($3 is not null and $4 = $5))');
    });

    it('403s a site-restricted caller, as the delete does, without reading any rule (#12002)', async () => {
      setPartnerAuth('all');
      authRef.current = { ...authRef.current, scope: 'organization', orgId: 'org-1', allowedSiteIds: ['site-1'] } as typeof authRef.current;
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, orgId: 'org-1', partnerId: null };
      routingUpdateRef.selectRows = [{ id: 'other-site', name: 'Site B pager', isDefault: false, channelIds: [CHANNEL_ID] }];

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}/routing-impact`);

      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe(SITE_CEILING_WRITE_DENIED_MESSAGE);
      expect(routingUpdateRef.where).toBeUndefined();
    });

    it('403s a partner-wide channel without the partner-wide capability, as the delete does (#12002)', async () => {
      setPartnerAuth('none');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}/routing-impact`);

      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
      expect(routingUpdateRef.where).toBeUndefined();
    });

    it('returns 404 for a channel the caller cannot see (#12002)', async () => {
      setPartnerAuth('all');
      existingRowRef.current = undefined;
      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}/routing-impact`);
      expect(res.status).toBe(404);
    });
  });

  describe('POST /alerts/channels/:id/test', () => {
    it('403s a partner-wide channel without the partner-wide capability — test-send fires REAL external notifications', async () => {
      setPartnerAuth('selected');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };

      const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}/test`, { method: 'POST' });

      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
    });

    it('409s a test-send when the channel has no notification_channel_configs row (#6379)', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, config: null };
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await makeApp().request(`/alerts/channels/${CHANNEL_ID}/test`, { method: 'POST' });

        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('Notification channel has no stored configuration');
        expect(updateSetRef.current).toBeUndefined();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('POST /alerts/channels (ownerScope: partner)', () => {
    const partnerWideBody = {
      ownerScope: 'partner',
      name: 'Fleet Webhook',
      type: 'webhook',
      config: { url: 'https://hooks.example.com/x', method: 'POST' },
      enabled: true,
    };

    it('403s without the partner-wide capability (orgAccess selected)', async () => {
      setPartnerAuth('selected');

      const res = await makeApp().request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partnerWideBody),
      });

      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
      expect(insertedRef.current).toBeUndefined();
    });

    it('201s with full partner org access and inserts { orgId: null, partnerId } (orgAccess all)', async () => {
      setPartnerAuth('all');

      const res = await makeApp().request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partnerWideBody),
      });

      expect(res.status).toBe(201);
      expect(insertedRef.current?.orgId).toBeNull();
      expect(insertedRef.current?.partnerId).toBe(PARTNER_ID);
      const body = (await res.json()) as { name: string };
      expect(body.name).toBe('Fleet Webhook');
    });
  });

  describe('channel message templates (#14411)', () => {
    const webhookBody = {
      name: 'Hook',
      type: 'webhook',
      config: { url: 'https://hooks.example.com/x', method: 'POST' },
      enabled: true,
    };
    const send = (method: 'POST' | 'PUT', body: unknown) =>
      makeApp().request(method === 'POST' ? '/alerts/channels' : `/alerts/channels/${CHANNEL_ID}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    it('persists and returns templates on create', async () => {
      setPartnerAuth('all');
      const templates = { alert_triggered: '{{alertName}} fired', alert_resolved: '{{alertName}} cleared' };
      const res = await send('POST', { ...webhookBody, ownerScope: 'partner', templates });
      expect(res.status).toBe(201);
      expect(insertedRef.current?.templates).toEqual(templates);
      expect(((await res.json()) as { templates: unknown }).templates).toEqual(templates);
    });

    it('persists templates on update and returns them', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, templates: {} };
      const templates = { alert_triggered: 'Down: {{deviceName}}' };
      const res = await send('PUT', { templates });
      expect(res.status).toBe(200);
      expect(updateSetRef.current?.templates).toEqual(templates);
      expect(((await res.json()) as { templates: unknown }).templates).toEqual(templates);
    });

    it('clears stored templates when an update sends an empty object', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, templates: { alert_triggered: 'old' } };
      const res = await send('PUT', { templates: {} });
      expect(res.status).toBe(200);
      expect(updateSetRef.current?.templates).toEqual({});
    });

    it('leaves templates untouched when an update omits them', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL, templates: { alert_triggered: 'old' } };
      const res = await send('PUT', { name: 'Renamed' });
      expect(res.status).toBe(200);
      expect(updateSetRef.current).not.toHaveProperty('templates');
    });

    it('rejects unknown template keys and oversized templates', async () => {
      setPartnerAuth('all');
      existingRowRef.current = { ...PARTNER_WIDE_CHANNEL };
      expect((await send('PUT', { templates: { alert_other: 'x' } })).status).toBe(400);
      expect((await send('PUT', { templates: { alert_triggered: 'x'.repeat(5001) } })).status).toBe(400);
      expect((await send('POST', { ...webhookBody, ownerScope: 'partner', templates: { bogus: 'x' } })).status).toBe(400);
      expect(updateSetRef.current).toBeUndefined();
      expect(insertedRef.current).toBeUndefined();
    });
  });

  describe('POST /alerts/channels (email recipients, #12148)', () => {
    const postEmailChannel = (recipients: unknown) => {
      setPartnerAuth('all');
      return makeApp().request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerScope: 'partner',
          name: 'On-call email',
          type: 'email',
          config: { recipients },
          enabled: true,
        }),
      });
    };

    it('400s an email channel with an empty recipients list and saves nothing', async () => {
      const res = await postEmailChannel([]);

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; details: string[] };
      expect(body.error).toBe('Invalid email channel configuration');
      expect(body.details).toEqual(['At least one recipient is required']);
      expect(insertedRef.current).toBeUndefined();
    });

    it('201s an email channel with a valid recipient', async () => {
      const res = await postEmailChannel(['ops@example.com']);

      expect(res.status).toBe(201);
      expect(insertedRef.current?.type).toBe('email');
    });
  });
});
