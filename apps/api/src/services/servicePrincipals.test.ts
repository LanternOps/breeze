import { describe, it, expect, vi, beforeEach } from 'vitest';
import { desc } from 'drizzle-orm';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  servicePrincipals: { id: 'id', orgId: 'orgId', status: 'status', scopes: 'scopes' },
  apiKeys: {
    id: 'id',
    orgId: 'orgId',
    principalId: 'principalId',
    principalType: 'principalType',
    status: 'status',
    scopes: 'scopes',
    mcpDomains: 'mcpDomains',
    mcpToolListMode: 'mcpToolListMode',
    createdAt: 'createdAt',
    createdBy: 'createdBy',
    expiresAt: 'expiresAt',
  },
}));

vi.mock('./auditService', () => ({
  createAuditLogAsync: vi.fn(),
}));

vi.mock('./apiKeyAuthorization', () => ({
  isApiKeyCreatorActiveMember: vi.fn(),
  apiKeyCreatorBelongsToOrg: vi.fn(),
}));

import { createHash } from 'crypto';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { createAuditLogAsync } from './auditService';
import { apiKeyCreatorBelongsToOrg, isApiKeyCreatorActiveMember } from './apiKeyAuthorization';
import {
  createServicePrincipal,
  rotateServicePrincipalKey,
  disableServicePrincipal,
  migrateHumanKeyToServicePrincipal,
  ServicePrincipalNotFoundError,
  ApiKeyNotFoundError,
  ServicePrincipalMcpDomainsConflictError,
} from './servicePrincipals';

const PRINCIPAL_ID = 'principal-1';
const ORG_ID = 'org-1';
const ACTOR_ID = 'actor-1';

function mockSelectOnce(result: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(result),
      }),
    }),
  } as any);
}

// The takeover's read of the key under a row lock.
function mockLockedSelectOnce(result: unknown[]) {
  const forMock = vi.fn().mockResolvedValue(result);
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({ for: forMock }),
      }),
    }),
  } as any);
  return forMock;
}

// An update whose .set() argument the test inspects.
function mockInspectedUpdateOnce(result: unknown[]) {
  const setMock = vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(result) }),
  });
  vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as any);
  return setMock;
}

// The prior-keys read that rotation uses to carry mcp_domains (#6156).
function mockPriorKeysOnce(result: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue(result) }),
    }),
  } as any);
}

function mockInsertOnce(result: unknown[]) {
  vi.mocked(db.insert).mockReturnValueOnce({
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue(result),
    }),
  } as any);
}

function mockUpdateOnce(result: unknown[]) {
  const whereMock = vi.fn().mockReturnValue({
    returning: vi.fn().mockResolvedValue(result),
  });
  vi.mocked(db.update).mockReturnValueOnce({
    set: vi.fn().mockReturnValue({ where: whereMock }),
  } as any);
  return whereMock;
}

// The two "cascade revoke" writes (rotate, disable) don't call .returning() —
// they're plain update().set().where() awaited directly.
function mockBareUpdateOnce() {
  const whereMock = vi.fn().mockResolvedValue(undefined);
  vi.mocked(db.update).mockReturnValueOnce({
    set: vi.fn().mockReturnValue({ where: whereMock }),
  } as any);
  return whereMock;
}

describe('createServicePrincipal', () => {
  beforeEach(() => vi.clearAllMocks());

  it('inserts an active principal row and audits the creation', async () => {
    mockInsertOnce([
      { id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'], createdBy: ACTOR_ID },
    ]);

    const result = await createServicePrincipal({ orgId: ORG_ID, name: 'CI bot', scopes: ['ai:read'], createdBy: ACTOR_ID });

    expect(result).toMatchObject({ id: PRINCIPAL_ID, status: 'active' });
    expect(createAuditLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_ID, actorId: ACTOR_ID, action: 'service_principal.create', resourceId: PRINCIPAL_ID }),
    );
  });

  it('throws when the insert returns no row', async () => {
    mockInsertOnce([]);
    await expect(
      createServicePrincipal({ orgId: ORG_ID, name: 'CI bot', scopes: [], createdBy: ACTOR_ID }),
    ).rejects.toThrow('Failed to create service principal');
  });
});

describe('rotateServicePrincipalKey', () => {
  beforeEach(() => vi.clearAllMocks());

  it('throws ServicePrincipalNotFoundError when the principal does not exist', async () => {
    mockSelectOnce([]);
    await expect(rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID)).rejects.toThrow(ServicePrincipalNotFoundError);
  });

  it('revokes any prior active key for the principal, mints a new one, and returns the raw key once', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'] }]);
    mockPriorKeysOnce([]);
    const revokeWhere = mockBareUpdateOnce();
    mockInsertOnce([
      { id: 'key-new', orgId: ORG_ID, name: 'CI bot (service key)', keyPrefix: 'brz_abcdefgh', scopes: ['ai:read'], status: 'active' },
    ]);

    const result = await rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID);

    expect(revokeWhere).toHaveBeenCalled();
    expect(result.apiKeyId).toBe('key-new');
    expect(result.key).toMatch(/^brz_/);
    expect(result.keyPrefix).toBe('brz_abcdefgh');
    // NEVER audit the raw key or its hash.
    expect(createAuditLogAsync).toHaveBeenCalledTimes(1);
    const auditCall = vi.mocked(createAuditLogAsync).mock.calls[0]?.[0];
    expect(JSON.stringify(auditCall)).not.toContain(result.key);
  });
});

describe('rotateServicePrincipalKey mcp_domains carry (#6156)', () => {
  beforeEach(() => vi.clearAllMocks());

  function captureInsert(result: unknown[]) {
    const captured: { values?: Record<string, unknown> } = {};
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn((v: Record<string, unknown>) => {
        captured.values = v;
        return { returning: vi.fn().mockResolvedValue(result) };
      }),
    } as any);
    return captured;
  }

  it('rotation carries mcp_domains from the revoked key', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'] }]);
    // The active key is read (to carry its domains) before it is revoked.
    mockPriorKeysOnce([{ mcpDomains: ['tickets'], status: 'active' }]);
    mockBareUpdateOnce();
    const captured = captureInsert([{ id: 'key-new', keyPrefix: 'brz_abcdefgh' }]);

    await rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID);

    expect(captured.values).toHaveProperty('mcpDomains', ['tickets']);
  });

  it('rotation after the restricted key was revoked still carries its domains', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'] }]);
    // Newest first: no active key; the most recent (revoked) key was restricted.
    mockPriorKeysOnce([
      { mcpDomains: ['devices'], status: 'revoked' },
      { mcpDomains: null, status: 'revoked' },
    ]);
    mockBareUpdateOnce();
    const captured = captureInsert([{ id: 'key-new', keyPrefix: 'brz_abcdefgh' }]);

    await rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID);

    expect(captured.values).toHaveProperty('mcpDomains', ['devices']);
  });

  it('two active keys with different domains carry the narrower (never the union, never null)', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'] }]);
    mockPriorKeysOnce([
      { mcpDomains: null, status: 'active' },
      { mcpDomains: ['devices', 'tickets'], status: 'active' },
      { mcpDomains: ['tickets', 'scripts'], status: 'active' },
    ]);
    mockBareUpdateOnce();
    const captured = captureInsert([{ id: 'key-new', keyPrefix: 'brz_abcdefgh' }]);

    await rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID);

    expect(captured.values).toHaveProperty('mcpDomains', ['tickets']);
  });

  it('disjoint active restrictions refuse the rotation before anything is revoked', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'] }]);
    mockPriorKeysOnce([
      { mcpDomains: ['tickets'], status: 'active' },
      { mcpDomains: ['devices'], status: 'active' },
    ]);

    await expect(rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID)).rejects.toBeInstanceOf(ServicePrincipalMcpDomainsConflictError);
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rotation with no prior key at all mints an unrestricted (null) key', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'] }]);
    mockPriorKeysOnce([]);
    mockBareUpdateOnce();
    const captured = captureInsert([{ id: 'key-new', keyPrefix: 'brz_abcdefgh' }]);

    await rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID);

    expect(captured.values).toHaveProperty('mcpDomains', null);
  });
});

describe('rotateServicePrincipalKey mcp_tool_list_mode carry (#12429)', () => {
  beforeEach(() => vi.clearAllMocks());

  async function rotateWith(priorKeys: Array<Record<string, unknown>>) {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'active', scopes: ['ai:read'] }]);
    const orderBy = vi.fn().mockResolvedValue(priorKeys);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ orderBy }) }),
    } as any);
    mockBareUpdateOnce();
    let values: Record<string, unknown> | undefined;
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn((v: Record<string, unknown>) => {
        values = v;
        return { returning: vi.fn().mockResolvedValue([{ id: 'key-new', keyPrefix: 'brz_abcdefgh' }]) };
      }),
    } as any);
    await rotateServicePrincipalKey(PRINCIPAL_ID, ACTOR_ID);
    return { values: values!, orderBy, selected: vi.mocked(db.select).mock.calls[1]![0] as Record<string, unknown> };
  }

  // Rows as the query returns them: newest first.
  it.each([
    ["the active key's mode", [{ mcpDomains: null, mcpToolListMode: 'progressive', status: 'active' }], 'progressive'],
    ['two active keys disagreeing: the newer wins', [
      { mcpDomains: null, mcpToolListMode: 'full', status: 'active' },
      { mcpDomains: null, mcpToolListMode: 'progressive', status: 'active' },
    ], 'full'],
    ['a newer revoked key never beats an active one', [
      { mcpDomains: null, mcpToolListMode: 'full', status: 'revoked' },
      { mcpDomains: null, mcpToolListMode: 'progressive', status: 'active' },
    ], 'progressive'],
    ["an active key's null is kept, not replaced by an older key's mode", [
      { mcpDomains: null, mcpToolListMode: null, status: 'active' },
      { mcpDomains: null, mcpToolListMode: 'progressive', status: 'active' },
    ], null],
    ["only revoked history: the most recent key's mode", [
      { mcpDomains: null, mcpToolListMode: 'progressive', status: 'revoked' },
      { mcpDomains: null, mcpToolListMode: 'full', status: 'revoked' },
    ], 'progressive'],
    ['no prior key: null', [], null],
  ] as const)('%s', async (_name, priorKeys, expected) => {
    const { values, selected } = await rotateWith([...priorKeys]);
    expect(values).toHaveProperty('mcpToolListMode', expected);
    expect(selected).toHaveProperty('mcpToolListMode');
  });

  it('orders the prior keys by creation time, then id', async () => {
    const { orderBy } = await rotateWith([]);
    expect(orderBy).toHaveBeenCalledWith(desc('createdAt' as never), desc('id' as never));
  });
});

describe('disableServicePrincipal', () => {
  beforeEach(() => vi.clearAllMocks());

  it('throws ServicePrincipalNotFoundError when the principal does not exist', async () => {
    mockUpdateOnce([]);
    await expect(disableServicePrincipal(PRINCIPAL_ID, ACTOR_ID)).rejects.toThrow(ServicePrincipalNotFoundError);
  });

  // Guard-bite (a) supporting coverage: disable cascades to revoke every
  // active key for the principal (the auth-time deny is proven separately
  // in apiKeyAuthorization.test.ts).
  it('sets status=disabled and cascades api_keys.status=revoked for the principal', async () => {
    mockUpdateOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, name: 'CI bot', status: 'disabled' }]);
    const cascadeWhere = mockBareUpdateOnce();

    const result = await disableServicePrincipal(PRINCIPAL_ID, ACTOR_ID);

    expect(result.status).toBe('disabled');
    expect(cascadeWhere).toHaveBeenCalled();
    expect(createAuditLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'service_principal.disable', resourceId: PRINCIPAL_ID }),
    );
  });
});

describe('migrateHumanKeyToServicePrincipal', () => {
  beforeEach(() => vi.clearAllMocks());

  it('throws ServicePrincipalNotFoundError when the principal does not exist', async () => {
    mockSelectOnce([]);
    await expect(migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID)).rejects.toThrow(
      ServicePrincipalNotFoundError,
    );
  });

  it('throws ApiKeyNotFoundError when the key does not exist', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
    mockSelectOnce([]);
    await expect(migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID)).rejects.toThrow(
      ApiKeyNotFoundError,
    );
  });

  it('refuses to migrate a key belonging to a different org than the principal', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
    mockSelectOnce([{ id: 'key-1', orgId: 'org-other', principalType: 'human', scopes: ['ai:read'] }]);
    await expect(migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID)).rejects.toThrow(
      /different organization/,
    );
  });

  // This is THE ONLY mutation that flips principal_type human -> service.
  // Route-level org-admin gating (403 for non-admin) is covered in
  // routes/servicePrincipals.test.ts.
  it('re-points the key to the principal, clamping scopes to the intersection', async () => {
    mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
    mockSelectOnce([
      {
        id: 'key-1',
        orgId: ORG_ID,
        name: 'Old human key',
        principalType: 'human',
        status: 'active',
        createdBy: ACTOR_ID,
        expiresAt: null,
        scopes: ['ai:read', 'ai:execute_admin'],
      },
    ]);
    const updateWhere = mockUpdateOnce([
      { id: 'key-1', orgId: ORG_ID, name: 'Old human key', principalType: 'service', principalId: PRINCIPAL_ID, scopes: ['ai:read'] },
    ]);

    const result = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

    expect(result.principalType).toBe('service');
    expect(result.principalId).toBe(PRINCIPAL_ID);
    expect(result.scopes).toEqual(['ai:read']);
    expect(updateWhere).toHaveBeenCalled();
    expect(createAuditLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'service_principal.migrate_key',
        details: expect.objectContaining({ previousPrincipalType: 'human', clampedScopes: ['ai:read'] }),
      }),
    );
  });

  describe('accepts only an active human key the caller created or may take over', () => {
    const liveKey = {
      id: 'key-1',
      orgId: ORG_ID,
      name: 'Old human key',
      principalType: 'human',
      status: 'active',
      createdBy: ACTOR_ID,
      expiresAt: null,
      scopes: ['ai:read'],
    };

    it.each([
      ['a revoked key', { status: 'revoked' }],
      ['a key whose status is expired', { status: 'expired' }],
      ['a key past its expiry time', { expiresAt: new Date(Date.now() - 60_000) }],
      ['a key already on a service principal', { principalType: 'service' }],
    ])('refuses %s without changing it', async (_label, override) => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, ...override }]);

      await expect(
        migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID),
      ).rejects.toMatchObject({ name: 'ApiKeyNotMigratableError' });
      expect(db.update).not.toHaveBeenCalled();
      expect(createAuditLogAsync).not.toHaveBeenCalled();
    });

    it('migrates a live key that expires in the future', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, expiresAt: new Date(Date.now() + 3_600_000) }]);
      mockUpdateOnce([{ ...liveKey, principalType: 'service', principalId: PRINCIPAL_ID }]);

      const result = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      expect(result.principalType).toBe('service');
    });

    it('refuses a live colleague\'s key exactly like a key that does not exist', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'colleague-1' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(true);

      const refusal = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID).catch((e) => e);
      const missing = await (async () => {
        mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
        mockSelectOnce([]);
        return migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID).catch((e) => e);
      })();

      expect(refusal).toBeInstanceOf(ApiKeyNotFoundError);
      expect(missing).toBeInstanceOf(ApiKeyNotFoundError);
      expect(refusal.message).toBe(missing.message);
      expect(isApiKeyCreatorActiveMember).toHaveBeenCalledWith({ createdBy: 'colleague-1', orgId: ORG_ID });
      expect(db.update).not.toHaveBeenCalled();
      expect(createAuditLogAsync).not.toHaveBeenCalled();
    });

    it('lets an administrator take over a live key whose creator no longer belongs to the org', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'departed-1' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);
      mockLockedSelectOnce([{ ...liveKey, createdBy: 'departed-1' }]);
      vi.mocked(apiKeyCreatorBelongsToOrg).mockResolvedValueOnce(false);
      mockInspectedUpdateOnce([{ ...liveKey, createdBy: ACTOR_ID, principalType: 'service', principalId: PRINCIPAL_ID }]);

      const result = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      expect(result.principalType).toBe('service');
      expect(db.update).toHaveBeenCalledTimes(1);
      expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
        action: 'service_principal.migrate_key',
        actorId: ACTOR_ID,
        details: expect.objectContaining({ keyCreatorId: 'departed-1', keyCreatorStillMember: false }),
      }));
    });

    it('a takeover gives the key a new secret and the administrator as creator, and returns the secret once', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'departed-1', keyHash: 'old-hash', keyPrefix: 'brz_oldpref' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);
      const lock = mockLockedSelectOnce([{ ...liveKey, createdBy: 'departed-1', keyHash: 'old-hash' }]);
      vi.mocked(apiKeyCreatorBelongsToOrg).mockResolvedValueOnce(false);
      const set = mockInspectedUpdateOnce([{ ...liveKey, createdBy: ACTOR_ID, principalType: 'service', principalId: PRINCIPAL_ID }]);

      const result = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      expect(result.key).toMatch(/^brz_/);
      const written = set.mock.calls[0]![0];
      expect(written).toMatchObject({
        principalType: 'service',
        principalId: PRINCIPAL_ID,
        createdBy: ACTOR_ID,
        keyHash: createHash('sha256').update(result.key!).digest('hex'),
        keyPrefix: result.key!.slice(0, 12),
      });
      expect(written.keyHash).not.toBe('old-hash');
      // The lock, the membership re-check and the write share one system transaction.
      expect(lock).toHaveBeenCalledWith('update');
      expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
      expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
      expect(apiKeyCreatorBelongsToOrg).toHaveBeenCalledWith({ createdBy: 'departed-1', orgId: ORG_ID });
      // Only this key changes: nothing on the principal is revoked or minted.
      expect(db.update).toHaveBeenCalledTimes(1);
      expect(db.insert).not.toHaveBeenCalled();

      const audit = vi.mocked(createAuditLogAsync).mock.calls[0]![0];
      expect(audit).toMatchObject({
        action: 'service_principal.migrate_key',
        actorId: ACTOR_ID,
        details: expect.objectContaining({ keyCreatorId: 'departed-1', keyCreatorStillMember: false, secretReplaced: true }),
      });
      // Never the secret or its hash.
      expect(JSON.stringify(audit)).not.toContain(result.key!);
      expect(JSON.stringify(audit)).not.toContain(written.keyHash);
    });

    it('a creator back in the org by the time the takeover holds the key keeps it', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'departed-1' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);
      mockLockedSelectOnce([{ ...liveKey, createdBy: 'departed-1' }]);
      vi.mocked(apiKeyCreatorBelongsToOrg).mockResolvedValueOnce(true);

      await expect(
        migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID),
      ).rejects.toBeInstanceOf(ApiKeyNotFoundError);
      expect(db.update).not.toHaveBeenCalled();
      expect(createAuditLogAsync).not.toHaveBeenCalled();
    });

    it.each([
      ['revoked', { status: 'revoked' }],
      ['already on a service principal', { principalType: 'service' }],
      ['given a different creator', { createdBy: 'someone-else' }],
    ])('a takeover refuses a key %s by the time it holds the lock', async (_label, override) => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'departed-1' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);
      mockLockedSelectOnce([{ ...liveKey, createdBy: 'departed-1', ...override }]);

      await expect(
        migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID),
      ).rejects.toMatchObject({ name: 'ApiKeyNotMigratableError' });
      expect(db.update).not.toHaveBeenCalled();
      expect(createAuditLogAsync).not.toHaveBeenCalled();
    });

    it('the creator\'s own move keeps the secret and the creator and returns no secret', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([liveKey]);
      const set = mockInspectedUpdateOnce([{ ...liveKey, principalType: 'service', principalId: PRINCIPAL_ID }]);

      const result = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      expect(result.key).toBeUndefined();
      const written = set.mock.calls[0]![0];
      expect(written).not.toHaveProperty('keyHash');
      expect(written).not.toHaveProperty('keyPrefix');
      expect(written).not.toHaveProperty('createdBy');
      expect(apiKeyCreatorBelongsToOrg).not.toHaveBeenCalled();
      expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
        details: expect.objectContaining({ keyCreatorStillMember: null, secretReplaced: false }),
      }));
    });

    it('does not ask about membership when the caller created the key', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([liveKey]);
      mockUpdateOnce([{ ...liveKey, principalType: 'service', principalId: PRINCIPAL_ID }]);

      await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      expect(isApiKeyCreatorActiveMember).not.toHaveBeenCalled();
    });

    it('lets an administrator adopt again a key on this principal whose recorded owner has left', async () => {
      const serviceKey = { ...liveKey, createdBy: 'departed-admin', principalType: 'service', principalId: PRINCIPAL_ID, keyHash: 'old-hash' };
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([serviceKey]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);
      mockLockedSelectOnce([serviceKey]);
      vi.mocked(apiKeyCreatorBelongsToOrg).mockResolvedValueOnce(false);
      const set = mockInspectedUpdateOnce([{ ...serviceKey, createdBy: ACTOR_ID, keyHash: 'new-hash' }]);

      const result = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      expect(result.key).toMatch(/^brz_/);
      expect(set.mock.calls[0]![0]).toMatchObject({
        principalId: PRINCIPAL_ID,
        createdBy: ACTOR_ID,
        keyHash: createHash('sha256').update(result.key!).digest('hex'),
      });
      expect(apiKeyCreatorBelongsToOrg).toHaveBeenCalledWith({ createdBy: 'departed-admin', orgId: ORG_ID });
      expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
        details: expect.objectContaining({ previousPrincipalType: 'service', keyCreatorId: 'departed-admin', secretReplaced: true }),
      }));
    });

    it('does not move a key of another service principal, even when its recorded owner has left', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'departed-admin', principalType: 'service', principalId: 'principal-other' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);

      await expect(
        migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID),
      ).rejects.toMatchObject({ name: 'ApiKeyNotMigratableError' });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('the result carries no key hash, on the creator\'s move and on a takeover', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([liveKey]);
      mockUpdateOnce([{ ...liveKey, principalType: 'service', principalId: PRINCIPAL_ID, keyHash: 'stored-hash' }]);
      const moved = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'departed-1' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);
      mockLockedSelectOnce([{ ...liveKey, createdBy: 'departed-1' }]);
      vi.mocked(apiKeyCreatorBelongsToOrg).mockResolvedValueOnce(false);
      mockInspectedUpdateOnce([{ ...liveKey, createdBy: ACTOR_ID, principalType: 'service', principalId: PRINCIPAL_ID, keyHash: 'new-hash' }]);
      const adopted = await migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID);

      expect(moved).not.toHaveProperty('keyHash');
      expect(adopted).not.toHaveProperty('keyHash');
      expect(adopted.key).toMatch(/^brz_/);
      expect(moved.id).toBe('key-1');
    });

    it('refuses a revoked key of a departed creator as not migratable', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([{ ...liveKey, createdBy: 'departed-1', status: 'revoked' }]);
      vi.mocked(isApiKeyCreatorActiveMember).mockResolvedValueOnce(false);

      await expect(
        migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID),
      ).rejects.toMatchObject({ name: 'ApiKeyNotMigratableError' });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses when the key stops being migratable between the read and the write', async () => {
      mockSelectOnce([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }]);
      mockSelectOnce([liveKey]);
      // The guarded UPDATE matches no row: the key was revoked in between.
      mockUpdateOnce([]);

      await expect(
        migrateHumanKeyToServicePrincipal('key-1', PRINCIPAL_ID, ACTOR_ID),
      ).rejects.toMatchObject({ name: 'ApiKeyNotMigratableError' });
      expect(createAuditLogAsync).not.toHaveBeenCalled();
    });
  });
});
