/**
 * Security regression test: AI-tool notification-channel create/update paths
 * must validate config and encrypt secret fields before persisting — mirroring
 * the canonical HTTP route (apps/api/src/routes/alerts/channels.ts).
 *
 * Ensures plaintext secrets never land in the DB via the AI tool path.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---- hoisted mocks -------------------------------------------------------

const mocks = vi.hoisted(() => ({
  dbInsert: vi.fn(),
  dbSelect: vi.fn(),
  dbUpdate: vi.fn(),
  dbDelete: vi.fn(),
  encryptNotificationChannelConfig: vi.fn(),
  decryptNotificationChannelConfig: vi.fn(),
  isMaskedIntegrationSecret: vi.fn((value: unknown) => typeof value === 'string' && /^\*+$/.test(value)),
  validateNotificationChannelConfig: vi.fn(),
  publishEvent: vi.fn().mockResolvedValue('event-1'),
  emitAlertStateFeedback: vi.fn().mockResolvedValue(undefined),
  resolveSiteAllowedDeviceIds: vi.fn().mockResolvedValue(null),
  deviceIdSiteDenied: vi.fn().mockReturnValue(false),
  createAuditLogAsync: vi.fn(),
  systemContexts: vi.fn(),
}));

// The Breeze-managed org refusal is classified elsewhere (protectedOrg.test.ts); an ordinary org here.
vi.mock('./unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../db', () => {
  const dbMock = {
    insert: mocks.dbInsert,
    select: mocks.dbSelect,
    update: mocks.dbUpdate,
    delete: mocks.dbDelete,
    // Channel row + config row (#6379) commit together inside db.transaction.
    // The mocked insert/update above already stand in for the tx executor.
    transaction: (fn: (tx: unknown) => unknown) => fn(dbMock),
  };
  return {
    db: dbMock,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => { mocks.systemContexts(); return fn(); },
  };
});

vi.mock('./notificationChannelSecrets', () => ({
  encryptNotificationChannelConfig: mocks.encryptNotificationChannelConfig,
  decryptNotificationChannelConfig: mocks.decryptNotificationChannelConfig,
  isMaskedIntegrationSecret: mocks.isMaskedIntegrationSecret,
}));

vi.mock('../routes/alerts/helpers', () => ({
  validateNotificationChannelConfig: mocks.validateNotificationChannelConfig,
}));

vi.mock('./eventBus', () => ({
  publishEvent: mocks.publishEvent,
}));

vi.mock('./mlFeedbackEmitters', () => ({
  emitAlertStateFeedback: mocks.emitAlertStateFeedback,
}));

vi.mock('./aiToolsSiteScope', () => ({
  resolveSiteAllowedDeviceIds: mocks.resolveSiteAllowedDeviceIds,
  deviceIdSiteDenied: mocks.deviceIdSiteDenied,
}));

vi.mock('./auditService', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAuditLogAsync: mocks.createAuditLogAsync,
}));

// ---- imports (after mocks) -----------------------------------------------

import { PgDialect } from 'drizzle-orm/pg-core';
import { eq, type SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerAlertTools } from './aiToolsAlerts';
import { notificationRoutingRules } from '../db/schema';

// ---- helpers ----------------------------------------------------------------

function getHandler(name: string): AiTool['handler'] {
  const registry = new Map<string, AiTool>();
  registerAlertTools(registry);
  const tool = registry.get(name);
  if (!tool) throw new Error(`Tool "${name}" not registered`);
  return tool.handler;
}

function makeAuth(orgId = 'org-1'): AuthContext {
  return {
    user: {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'user@example.com',
      name: 'User',
      isPlatformAdmin: false,
    },
    token: {} as never,
    partnerId: null,
    orgId,
    scope: 'organization',
    accessibleOrgIds: [orgId],
    orgCondition: () => undefined,
    canAccessOrg: (id: string) => id === orgId,
  } as unknown as AuthContext;
}

// Partner-scoped caller (#2130): partnerOrgAccess gates administration of
// partner-wide (orgId NULL) rows via canManagePartnerWidePolicies.
function makePartnerAuth(
  partnerOrgAccess: 'all' | 'selected' | 'none',
  partnerId = 'partner-1',
): AuthContext {
  return {
    user: {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'partner-admin@msp.example',
      name: 'Partner Admin',
      isPlatformAdmin: false,
    },
    token: {} as never,
    partnerId,
    orgId: null,
    scope: 'partner',
    partnerOrgAccess,
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
  } as unknown as AuthContext;
}

const PLAINTEXT_WEBHOOK_URL = 'https://hooks.slack.com/services/SECRET_TOKEN';
const ENCRYPTED_STUB = 'enc:v3:stubCiphertext';

const SLACK_CONFIG = { webhookUrl: PLAINTEXT_WEBHOOK_URL };
const ENCRYPTED_CONFIG = { webhookUrl: ENCRYPTED_STUB };

// ---- tests: create ----------------------------------------------------------

describe('manage_notification_channels — create action', () => {
  let handler: AiTool['handler'];

  beforeEach(() => {
    vi.clearAllMocks();
    handler = getHandler('manage_notification_channels');
  });

  it('validates config before insert and returns error on invalid config', async () => {
    mocks.validateNotificationChannelConfig.mockReturnValue(['webhookUrl must be a non-empty string']);

    const result = JSON.parse(
      await handler(
        { action: 'create', name: 'My Slack', type: 'slack', config: { webhookUrl: '' }, enabled: true },
        makeAuth(),
      ) as string,
    );

    expect(mocks.validateNotificationChannelConfig).toHaveBeenCalledWith('slack', { webhookUrl: '' });
    expect(mocks.encryptNotificationChannelConfig).not.toHaveBeenCalled();
    expect(mocks.dbInsert).not.toHaveBeenCalled();
    expect(result.error).toMatch(/invalid/i);
    expect(result.details).toContain('webhookUrl must be a non-empty string');
  });

  it('encrypts config before insert when validation passes', async () => {
    mocks.validateNotificationChannelConfig.mockReturnValue([]);
    mocks.encryptNotificationChannelConfig.mockReturnValue(ENCRYPTED_CONFIG);

    const insertReturningMock = vi.fn().mockResolvedValue([
      { id: 'chan-1', name: 'My Slack', type: 'slack' },
    ]);
    // Serves both db.insert() calls (#6379): the channel row insert chains
    // .returning(), writeNotificationChannelConfig's insert chains
    // .onConflictDoUpdate() instead.
    const insertValuesMock = vi.fn(() => ({
      returning: insertReturningMock,
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    }));
    mocks.dbInsert.mockReturnValue({ values: insertValuesMock });

    const result = JSON.parse(
      await handler(
        { action: 'create', name: 'My Slack', type: 'slack', config: SLACK_CONFIG, enabled: true },
        makeAuth(),
      ) as string,
    );

    // validate was called with the raw (plaintext) config
    expect(mocks.validateNotificationChannelConfig).toHaveBeenCalledWith('slack', SLACK_CONFIG);

    // encrypt was called before insert
    expect(mocks.encryptNotificationChannelConfig).toHaveBeenCalledWith('slack', SLACK_CONFIG);

    // the channel row insert (call 0) no longer carries config (#6379)
    const channelInsertValues = (insertValuesMock.mock.calls[0] as any)[0] as Record<string, unknown>;
    expect(channelInsertValues.config).toBeUndefined();

    // the value passed to writeNotificationChannelConfig's insert (call 1)
    // must use the ENCRYPTED config
    const insertedValues = (insertValuesMock.mock.calls[1] as any)[0] as Record<string, unknown>;
    expect(insertedValues.channelId).toBe('chan-1');
    expect(insertedValues.config).toEqual(ENCRYPTED_CONFIG);
    // plaintext secret must NOT be stored
    expect(JSON.stringify(insertedValues.config)).not.toContain(PLAINTEXT_WEBHOOK_URL);

    expect(result.success).toBe(true);
    expect(result.channelId).toBe('chan-1');
  });

  it('returns error when org context is missing', async () => {
    const auth = makeAuth('org-1');
    auth.orgId = null as unknown as string;
    (auth as unknown as { accessibleOrgIds: string[] }).accessibleOrgIds = [];

    const result = JSON.parse(
      await handler(
        { action: 'create', name: 'X', type: 'slack', config: SLACK_CONFIG },
        auth,
      ) as string,
    );

    expect(result.error).toMatch(/organization context required/i);
    expect(mocks.dbInsert).not.toHaveBeenCalled();
  });
});

// ---- tests: write-org resolution (#6667) -----------------------------------

describe('manage_notification_channels — create write-org resolution (#6667)', () => {
  let handler: AiTool['handler'];

  // A partner tech reachable to TWO orgs with no anchored auth.orgId — the
  // shape that silently picked accessibleOrgIds[0] before the fix.
  function multiOrgAuth(): AuthContext {
    return {
      user: { id: 'u1', email: 'tech@test.com', name: 'Tech', isPlatformAdmin: false },
      token: {} as never,
      partnerId: 'partner-1',
      orgId: null,
      scope: 'partner',
      accessibleOrgIds: ['org-1', 'org-2'],
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => id === 'org-1' || id === 'org-2',
    } as unknown as AuthContext;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    handler = getHandler('manage_notification_channels');
    mocks.validateNotificationChannelConfig.mockReturnValue([]);
    mocks.encryptNotificationChannelConfig.mockReturnValue(ENCRYPTED_CONFIG);
  });

  it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
    const result = JSON.parse(
      await handler(
        { action: 'create', name: 'My Slack', type: 'slack', config: SLACK_CONFIG, enabled: true },
        multiOrgAuth(),
      ) as string,
    );

    expect(result.error).toBe('orgId is required: you have access to multiple organizations');
    expect(mocks.dbInsert).not.toHaveBeenCalled();
  });

  it('uses the explicit accessible orgId for the insert', async () => {
    const insertReturningMock = vi.fn().mockResolvedValue([{ id: 'chan-1', name: 'My Slack', type: 'slack' }]);
    const insertValuesMock = vi.fn(() => ({
      returning: insertReturningMock,
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    }));
    mocks.dbInsert.mockReturnValue({ values: insertValuesMock });

    const result = JSON.parse(
      await handler(
        { action: 'create', name: 'My Slack', type: 'slack', config: SLACK_CONFIG, enabled: true, orgId: 'org-2' },
        multiOrgAuth(),
      ) as string,
    );

    expect(result.success).toBe(true);
    const insertedValues = (insertValuesMock.mock.calls[0] as any)[0] as Record<string, unknown>;
    expect(insertedValues.orgId).toBe('org-2');
  });

  it('refuses a channel on the partner\'s Quick Support org and writes nothing', async () => {
    const { managedOrgRefusal } = await import('./unassignedPool/protectedOrg');
    vi.mocked(managedOrgRefusal).mockResolvedValueOnce({
      error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
      code: 'ORG_PROTECTED',
    });
    const result = JSON.parse(
      await handler(
        { action: 'create', name: 'My Slack', type: 'slack', config: SLACK_CONFIG, enabled: true, orgId: 'org-2' },
        multiOrgAuth(),
      ) as string,
    );
    expect(result).toMatchObject({ code: 'ORG_PROTECTED' });
    expect(managedOrgRefusal).toHaveBeenCalledWith('org-2');
    expect(mocks.dbInsert).not.toHaveBeenCalled();
  });
});

// ---- tests: update ----------------------------------------------------------

describe('manage_notification_channels — update action', () => {
  let handler: AiTool['handler'];

  const EXISTING_CHANNEL = {
    id: 'chan-1',
    orgId: 'org-1',
    name: 'My Slack',
    type: 'slack',
    config: { webhookUrl: ENCRYPTED_STUB },
    enabled: true,
  };

  // selectNotificationChannelsWithConfig (services/notificationChannelConfig.ts,
  // #6379) chains .leftJoin().where().orderBy().$dynamic() before the terminal
  // .limit(1) — not the old bare .from().where().limit(1).
  function mockChannelLookup(channel: unknown | null) {
    mocks.dbSelect.mockReturnValueOnce({
      from: vi.fn(() => ({
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              $dynamic: vi.fn(() => ({
                limit: vi.fn().mockResolvedValue(channel ? [channel] : []),
              })),
            })),
          })),
        })),
      })),
    });
  }

  function mockUpdateChain() {
    mocks.dbUpdate.mockReturnValueOnce({
      set: vi.fn(() => ({
        where: vi.fn().mockResolvedValue(undefined),
      })),
    });
  }

  // writeNotificationChannelConfig's insert (#6379) — queue this whenever a
  // test's patch includes `config`, since the update action now writes it via
  // a separate insert into notification_channel_configs, not db.update().set().
  // The legacy notification_channels.config column is gone (#7028), so
  // nothing else is written: the channel row's db.update() is the only update.
  function mockConfigInsertChain() {
    const values = vi.fn(() => ({ onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }));
    mocks.dbInsert.mockReturnValueOnce({ values });
    return values;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    handler = getHandler('manage_notification_channels');
  });

  it('refuses an update to a channel of the Quick Support org and writes nothing', async () => {
    const { managedOrgRefusal } = await import('./unassignedPool/protectedOrg');
    vi.mocked(managedOrgRefusal).mockResolvedValueOnce({
      error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
      code: 'ORG_PROTECTED',
    });
    mockChannelLookup(EXISTING_CHANNEL);

    const result = JSON.parse(
      await handler({ action: 'update', channelId: 'chan-1', name: 'Renamed' }, makeAuth()) as string,
    );

    expect(result).toMatchObject({ code: 'ORG_PROTECTED' });
    expect(managedOrgRefusal).toHaveBeenCalledWith('org-1');
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });

  it('validates merged config and returns error on invalid config', async () => {
    mockChannelLookup(EXISTING_CHANNEL);

    const mergedEncrypted = { webhookUrl: 'enc:v3:new' };
    mocks.encryptNotificationChannelConfig.mockReturnValue(mergedEncrypted);
    mocks.decryptNotificationChannelConfig.mockReturnValue({ webhookUrl: '' });
    mocks.validateNotificationChannelConfig.mockReturnValue(['webhookUrl must be a non-empty string']);

    const result = JSON.parse(
      await handler(
        { action: 'update', channelId: 'chan-1', config: { webhookUrl: '' } },
        makeAuth(),
      ) as string,
    );

    expect(mocks.validateNotificationChannelConfig).toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
    expect(result.error).toMatch(/invalid/i);
    expect(result.details).toContain('webhookUrl must be a non-empty string');
  });

  it('does not carry stored webhook authorization to a changed origin', async () => {
    const existing = {
      ...EXISTING_CHANNEL,
      type: 'webhook',
      config: { url: 'encrypted-url', authToken: 'encrypted-token' },
    };
    mockChannelLookup(existing);
    mocks.decryptNotificationChannelConfig.mockReturnValueOnce({
      url: 'https://hooks.example.com/notify',
      authType: 'bearer',
      authToken: 'stored-token',
    });

    const result = JSON.parse(
      await handler(
        {
          action: 'update',
          channelId: 'chan-1',
          config: { url: 'https://attacker.example/notify', authType: 'bearer' },
        },
        makeAuth(),
      ) as string,
    );

    expect(result.error).toMatch(/authorization.*re-entered/i);
    expect(mocks.encryptNotificationChannelConfig).not.toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });

  it('fails closed before encryption when assigning a first URL to stored authorization', async () => {
    const existing = {
      ...EXISTING_CHANNEL,
      type: 'webhook',
      config: { authToken: 'encrypted-token', headers: { Authorization: 'encrypted-header' } },
    };
    mockChannelLookup(existing);
    mocks.decryptNotificationChannelConfig.mockReturnValueOnce({
      authType: 'bearer',
      authToken: 'stored-token',
      headers: { Authorization: 'stored-header' },
    });

    const result = JSON.parse(
      await handler(
        {
          action: 'update',
          channelId: 'chan-1',
          config: { url: 'https://replacement.example/notify', authType: 'bearer' },
        },
        makeAuth(),
      ) as string,
    );

    expect(result.error).toMatch(/authorization.*re-entered/i);
    expect(mocks.encryptNotificationChannelConfig).not.toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'explicit clear',
      patch: {
        url: 'https://replacement.example/notify',
        authType: 'none',
        authToken: null,
        headers: {},
      },
    },
    {
      label: 'complete re-entry',
      patch: {
        url: 'https://replacement.example/notify',
        authType: 'bearer',
        authToken: 'replacement-token',
        headers: { Authorization: 'replacement-header' },
      },
    },
  ])('allows a first URL after $label', async ({ patch }) => {
    const existing = {
      ...EXISTING_CHANNEL,
      type: 'webhook',
      config: { authToken: 'encrypted-token', headers: { Authorization: 'encrypted-header' } },
    };
    mockChannelLookup(existing);
    mocks.decryptNotificationChannelConfig
      .mockReturnValueOnce({
        authType: 'bearer',
        authToken: 'stored-token',
        headers: { Authorization: 'stored-header' },
      })
      .mockReturnValueOnce(patch);
    mocks.encryptNotificationChannelConfig.mockReturnValueOnce({ encrypted: true });
    mocks.validateNotificationChannelConfig.mockReturnValueOnce([]);
    mockUpdateChain();
    const configValues = mockConfigInsertChain();

    const result = JSON.parse(
      await handler({ action: 'update', channelId: 'chan-1', config: patch }, makeAuth()) as string,
    );

    expect(result.success).toBe(true);
    expect(mocks.encryptNotificationChannelConfig).toHaveBeenCalled();
    expect(mocks.dbUpdate).toHaveBeenCalled();
    // The new config lands in notification_channel_configs (#6379), not in the
    // notificationChannels row itself.
    expect(configValues).toHaveBeenCalledWith({ channelId: 'chan-1', config: { encrypted: true } });
    // ...and nowhere else: the legacy column mirror is gone (#7028), so the
    // channel row update is the only db.update().
    expect(mocks.dbUpdate).toHaveBeenCalledTimes(1);
  });

  it('rejects a channel type change before any crypto runs (would corrupt the row)', async () => {
    mockChannelLookup(EXISTING_CHANNEL); // existing type: 'slack'

    const result = JSON.parse(
      await handler(
        { action: 'update', channelId: 'chan-1', type: 'webhook', config: { url: 'https://x' } },
        makeAuth(),
      ) as string,
    );

    expect(result.error).toMatch(/type cannot be changed/i);
    // Must short-circuit BEFORE encrypt/validate/update, which all run under the
    // OLD type — otherwise config is encrypted/validated for 'slack' but stored as 'webhook'.
    expect(mocks.encryptNotificationChannelConfig).not.toHaveBeenCalled();
    expect(mocks.validateNotificationChannelConfig).not.toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });

  it('encrypts config (merging with existing) before update when validation passes', async () => {
    mockChannelLookup(EXISTING_CHANNEL);

    const newPlainConfig = { webhookUrl: 'https://hooks.slack.com/services/NEW_TOKEN' };
    const mergedEncrypted = { webhookUrl: 'enc:v3:newEncrypted' };
    const decryptedForValidation = { webhookUrl: 'https://hooks.slack.com/services/NEW_TOKEN' };

    mocks.encryptNotificationChannelConfig.mockReturnValue(mergedEncrypted);
    mocks.decryptNotificationChannelConfig.mockReturnValue(decryptedForValidation);
    mocks.validateNotificationChannelConfig.mockReturnValue([]);

    // The only db.update() is the channel row (no legacy mirror since #7028).
    const setMock = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
    mocks.dbUpdate.mockReturnValueOnce({ set: setMock });
    const configValues = mockConfigInsertChain();

    const result = JSON.parse(
      await handler(
        { action: 'update', channelId: 'chan-1', config: newPlainConfig },
        makeAuth(),
      ) as string,
    );

    // encrypt was called with incoming config AND existing config (for merge)
    expect(mocks.encryptNotificationChannelConfig).toHaveBeenCalledWith(
      'slack',
      newPlainConfig,
      EXISTING_CHANNEL.config,
    );

    // decrypt was called on the merged result for validation
    expect(mocks.decryptNotificationChannelConfig).toHaveBeenCalledWith('slack', mergedEncrypted);

    // validate was called on the decrypted form
    expect(mocks.validateNotificationChannelConfig).toHaveBeenCalledWith('slack', decryptedForValidation);

    // notificationChannels.set() must NOT carry config any more — it now goes
    // through a separate notification_channel_configs insert (#6379).
    const setCallArg = (setMock.mock.calls[0] as any)[0] as Record<string, unknown>;
    expect(setCallArg.config).toBeUndefined();

    // the value passed to writeNotificationChannelConfig's insert must store
    // the ENCRYPTED merged config
    expect(configValues).toHaveBeenCalledWith({ channelId: 'chan-1', config: mergedEncrypted });
    expect(mocks.dbUpdate).toHaveBeenCalledTimes(1);
    // plaintext must NOT appear in the persisted value
    expect(JSON.stringify(mergedEncrypted)).not.toContain('NEW_TOKEN');

    expect(result.success).toBe(true);
  });

  it('skips encrypt/validate when no config is provided in update', async () => {
    mockChannelLookup(EXISTING_CHANNEL);
    mockUpdateChain();

    const result = JSON.parse(
      await handler(
        { action: 'update', channelId: 'chan-1', name: 'Renamed Channel' },
        makeAuth(),
      ) as string,
    );

    expect(mocks.encryptNotificationChannelConfig).not.toHaveBeenCalled();
    expect(mocks.validateNotificationChannelConfig).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  it('refuses a config update when the channel has no notification_channel_configs row (#6379)', async () => {
    mockChannelLookup({ ...EXISTING_CHANNEL, config: null });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = JSON.parse(
        await handler(
          { action: 'update', channelId: 'chan-1', config: SLACK_CONFIG },
          makeAuth(),
        ) as string,
      );

      expect(result.error).toBe('Notification channel has no stored configuration');
      expect(mocks.encryptNotificationChannelConfig).not.toHaveBeenCalled();
      expect(mocks.dbUpdate).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('returns error when channel not found', async () => {
    mockChannelLookup(null);

    const result = JSON.parse(
      await handler(
        { action: 'update', channelId: 'nonexistent', config: SLACK_CONFIG },
        makeAuth(),
      ) as string,
    );

    expect(result.error).toMatch(/not found/i);
    expect(mocks.encryptNotificationChannelConfig).not.toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });
});

// ---- tests: partner-wide gating (#2130) --------------------------------
//
// A partner-wide channel (orgId NULL, partnerId = owning partner) is visible
// to any caller on that partner (dual-axis lookup, same as the HTTP route's
// getNotificationChannelWithOrgCheck), but administrable only when
// canManagePartnerWidePolicies(auth) is true — i.e. partnerOrgAccess 'all'.
// partnerWideAccess.ts is a dependency-free leaf and intentionally NOT mocked.

describe('manage_notification_channels — partner-wide gating (#2130)', () => {
  let handler: AiTool['handler'];

  const PARTNER_ID = 'partner-1';
  const PARTNER_WIDE_CHANNEL = {
    id: 'chan-partner-wide',
    orgId: null,
    partnerId: PARTNER_ID,
    name: 'Fleet Slack',
    type: 'slack',
    config: { webhookUrl: ENCRYPTED_STUB },
    enabled: true,
  };

  // selectNotificationChannelsWithConfig (services/notificationChannelConfig.ts,
  // #6379) chains .leftJoin().where().orderBy().$dynamic() before the terminal
  // .limit(1) — not the old bare .from().where().limit(1).
  function mockChannelLookup(channel: unknown | null) {
    mocks.dbSelect.mockReturnValueOnce({
      from: vi.fn(() => ({
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              $dynamic: vi.fn(() => ({
                limit: vi.fn().mockResolvedValue(channel ? [channel] : []),
              })),
            })),
          })),
        })),
      })),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    handler = getHandler('manage_notification_channels');
  });

  it('update: denies a partner-wide channel without full partner org access', async () => {
    mockChannelLookup(PARTNER_WIDE_CHANNEL);

    const result = JSON.parse(
      await handler(
        { action: 'update', channelId: PARTNER_WIDE_CHANNEL.id, name: 'Hijacked' },
        makePartnerAuth('selected', PARTNER_ID),
      ) as string,
    );

    expect(result.error).toMatch(/partner-wide/i);
    expect(result.error).toMatch(/full partner org access/i);
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });

  it('update: allows a partner-wide channel with full partner org access', async () => {
    mockChannelLookup(PARTNER_WIDE_CHANNEL);
    const setMock = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
    mocks.dbUpdate.mockReturnValue({ set: setMock });

    const result = JSON.parse(
      await handler(
        { action: 'update', channelId: PARTNER_WIDE_CHANNEL.id, name: 'Renamed Fleet Slack' },
        makePartnerAuth('all', PARTNER_ID),
      ) as string,
    );

    expect(result.success).toBe(true);
    expect(mocks.dbUpdate).toHaveBeenCalled();
    const setCallArg = (setMock.mock.calls[0] as any)[0] as Record<string, unknown>;
    expect(setCallArg.name).toBe('Renamed Fleet Slack');
  });

  it('delete: denies a partner-wide channel without full partner org access', async () => {
    mocks.dbSelect.mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([PARTNER_WIDE_CHANNEL]),
        })),
      })),
    });

    const result = JSON.parse(
      await handler(
        { action: 'delete', channelId: PARTNER_WIDE_CHANNEL.id },
        makePartnerAuth('none', PARTNER_ID),
      ) as string,
    );

    expect(result.error).toMatch(/partner-wide/i);
    expect(result.error).toMatch(/full partner org access/i);
    expect(mocks.dbDelete).not.toHaveBeenCalled();
  });

  it('delete: allows a partner-wide channel with full partner org access', async () => {
    mocks.dbSelect.mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([PARTNER_WIDE_CHANNEL]),
        })),
      })),
    });
    const deleteWhereMock = vi.fn().mockResolvedValue(undefined);
    mocks.dbDelete.mockReturnValue({ where: deleteWhereMock });
    mocks.dbUpdate.mockReturnValue({ set: () => ({ where: () => ({ returning: vi.fn().mockResolvedValue([]) }) }) });

    const result = JSON.parse(
      await handler(
        { action: 'delete', channelId: PARTNER_WIDE_CHANNEL.id },
        makePartnerAuth('all', PARTNER_ID),
      ) as string,
    );

    expect(result.success).toBe(true);
    expect(mocks.dbDelete).toHaveBeenCalled();
  });

  function mockChannelDelete(channel: Record<string, unknown>, strippedRuleIds: string[] = []) {
    mocks.dbSelect.mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([channel]),
        })),
      })),
    });
    const order: string[] = [];
    const strip = { set: undefined as { channelIds: SQL; updatedAt: unknown } | undefined, where: undefined as SQL | undefined };
    mocks.dbUpdate.mockReturnValue({
      set: (vals: { channelIds: SQL; updatedAt: unknown }) => {
        strip.set = vals;
        return {
          where: (cond: SQL) => {
            strip.where = cond;
            order.push('strip');
            return { returning: () => Promise.resolve(strippedRuleIds.map((id) => ({ id }))) };
          },
        };
      },
    });
    mocks.dbDelete.mockReturnValue({ where: () => { order.push('delete'); return Promise.resolve(undefined); } });
    return { order, strip };
  }

  const ORG_CHANNEL = { ...PARTNER_WIDE_CHANNEL, id: 'chan-org', orgId: 'org-1', partnerId: null };
  const orgOneOnly = (column: Parameters<AuthContext['orgCondition']>[0]) => eq(column, 'org-1');
  const dialect = new PgDialect();
  const PARTNER_RULES = '(jsonb_exists("notification_routing_rules"."channel_ids", $1::text) and (("notification_routing_rules"."org_id" is null and "notification_routing_rules"."partner_id" = $2) or "notification_routing_rules"."org_id" in (select "organizations"."id" from "organizations" where "organizations"."partner_id" = $3)))';

  it('delete: removes the channel from every routing rule that sends to it before deleting it (#12002)', async () => {
    const { order, strip } = mockChannelDelete(PARTNER_WIDE_CHANNEL);

    const result = JSON.parse(
      await handler(
        { action: 'delete', channelId: PARTNER_WIDE_CHANNEL.id },
        makePartnerAuth('all', PARTNER_ID),
      ) as string,
    );

    expect(result).toEqual({ success: true, message: `Channel "${PARTNER_WIDE_CHANNEL.name}" deleted` });
    expect(mocks.dbUpdate).toHaveBeenCalledWith(notificationRoutingRules);
    expect(order).toEqual(['strip', 'delete']);
    const set = dialect.sqlToQuery(strip.set!.channelIds);
    expect(set.sql).toBe('"notification_routing_rules"."channel_ids" - $1::text');
    expect(set.params).toEqual([PARTNER_WIDE_CHANNEL.id]);
    expect(strip.set!.updatedAt).toBeInstanceOf(Date);
    // The channel is the partner's: the partner's own rules and those of all its organizations, whatever the caller's context covers.
    const match = dialect.sqlToQuery(strip.where!);
    expect(match.sql).toBe(PARTNER_RULES);
    expect(match.params).toEqual([PARTNER_WIDE_CHANNEL.id, PARTNER_ID, PARTNER_ID]);
    expect(mocks.systemContexts).toHaveBeenCalledOnce();
  });

  it.each([
    ['a partner user without full org access', () => ({ ...makePartnerAuth('selected', PARTNER_ID), orgCondition: orgOneOnly })],
    ['an org user, whose token also carries the partner id', () => ({ ...makeAuth('org-1'), partnerId: PARTNER_ID, orgCondition: orgOneOnly })],
  ])('delete by %s strips the channel only from rules of orgs it can reach, never partner-wide rules (#12002)', async (_label, auth) => {
    const { strip } = mockChannelDelete(ORG_CHANNEL);

    const result = JSON.parse(
      await handler({ action: 'delete', channelId: ORG_CHANNEL.id }, auth() as unknown as AuthContext) as string,
    );

    expect(result.success).toBe(true);
    expect(mocks.systemContexts).not.toHaveBeenCalled();
    const match = dialect.sqlToQuery(strip.where!);
    expect(match.sql).toBe(
      '(jsonb_exists("notification_routing_rules"."channel_ids", $1::text) and ("notification_routing_rules"."org_id" is not null and "notification_routing_rules"."org_id" = $2))',
    );
    expect(match.params).toEqual([ORG_CHANNEL.id, 'org-1']);
  });

  it('delete by system scope strips an organization\'s channel from partner-wide rules too, and a partner\'s channel from that partner\'s rules only (#12002)', async () => {
    const systemAuth = { ...makeAuth('org-1'), scope: 'system', orgId: null, accessibleOrgIds: null } as unknown as AuthContext;

    const org = mockChannelDelete(ORG_CHANNEL);
    expect(JSON.parse(await handler({ action: 'delete', channelId: ORG_CHANNEL.id }, systemAuth) as string).success).toBe(true);
    const orgMatch = dialect.sqlToQuery(org.strip.where!);
    expect(orgMatch.sql).toBe(
      '(jsonb_exists("notification_routing_rules"."channel_ids", $1::text) and ("notification_routing_rules"."org_id" is not null or "notification_routing_rules"."org_id" is null))',
    );
    expect(orgMatch.params).toEqual([ORG_CHANNEL.id]);

    const wide = mockChannelDelete(PARTNER_WIDE_CHANNEL);
    expect(JSON.parse(await handler({ action: 'delete', channelId: PARTNER_WIDE_CHANNEL.id }, systemAuth) as string).success).toBe(true);
    const wideMatch = dialect.sqlToQuery(wide.strip.where!);
    expect(wideMatch.sql).toBe(PARTNER_RULES);
    expect(wideMatch.params).toEqual([PARTNER_WIDE_CHANNEL.id, PARTNER_ID, PARTNER_ID]);
  });

  it('delete: the audit entry names the routing rules the channel was removed from (#12002)', async () => {
    mockChannelDelete(PARTNER_WIDE_CHANNEL, ['rule-a', 'default-row']);

    await handler({ action: 'delete', channelId: PARTNER_WIDE_CHANNEL.id }, makePartnerAuth('all', PARTNER_ID));

    expect(mocks.createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      orgId: null,
      partnerId: PARTNER_ID,
      action: 'notification_channel.delete',
      resourceType: 'notification_channel',
      resourceId: PARTNER_WIDE_CHANNEL.id,
      resourceName: PARTNER_WIDE_CHANNEL.name,
      details: expect.objectContaining({ routingRuleIds: ['rule-a', 'default-row'] }),
    }));
  });
});

// W02-D9 (#6756): `test` stays tier 2 ONLY while it sends nothing. The REST
// route (routes/alerts/channels.ts POST /:id/test) delivers a real message;
// this handler is a lookup stub. Making it real must red here and force a
// reclassification (anything that leaves the tenant cannot be tier 2).
describe('manage_notification_channels — test sends nothing (W02-D9, #6756)', () => {
  let handler: AiTool['handler'];
  beforeEach(() => {
    vi.clearAllMocks();
    handler = getHandler('manage_notification_channels');
  });

  it('a found channel returns a verification result with no outbound call, event or write', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    mocks.dbSelect.mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([{ id: 'chan-1', name: 'Ops Slack', type: 'slack', enabled: true }]),
        })),
      })),
    });
    const out = JSON.parse(await handler({ action: 'test', channelId: 'chan-1' }, makeAuth()));
    expect(out.success).toBe(true);
    expect(out.channel).toMatchObject({ id: 'chan-1', type: 'slack' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
    expect(mocks.dbInsert).not.toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
    expect(mocks.dbDelete).not.toHaveBeenCalled();
    // Never even reads the destination secret.
    expect(mocks.decryptNotificationChannelConfig).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
