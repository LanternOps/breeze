import { beforeEach, describe, expect, it, vi } from 'vitest';

// db is mocked so the handler never touches Postgres. The insert/update mocks
// double as spies that assert we never WRITE a fail-open autoApprove shape.
const { insertMock, updateMock, selectMock, resolvePolicyDeviceIdsMock, schedulePolicyDevicesMock, recordCredentialChangeMock, txn } = vi.hoisted(() => ({
  recordCredentialChangeMock: vi.fn(async () => undefined),
  txn: { depth: 0, log: [] as string[] },
  insertMock: vi.fn(),
  updateMock: vi.fn(),
  selectMock: vi.fn(),
  resolvePolicyDeviceIdsMock: vi.fn().mockResolvedValue(['device-1']),
  schedulePolicyDevicesMock: vi.fn().mockResolvedValue(['job-1']),
}));

// The Breeze-managed org refusal is classified elsewhere (protectedOrg.test.ts); an ordinary org here.
vi.mock('./unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../jobs/peripheralJobs', () => ({
  resolvePeripheralPolicyDeviceIds: resolvePolicyDeviceIdsMock,
  schedulePeripheralPolicyDevices: schedulePolicyDevicesMock,
}));

vi.mock('../db', () => ({
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
  hasDbAccessContext: () => false,
  db: {
    insert: insertMock,
    update: updateMock,
    select: selectMock,
  },
  withDbTransaction: async (fn: () => Promise<unknown>) => {
    txn.depth += 1;
    try {
      return await fn();
    } finally {
      txn.depth -= 1;
    }
  },
}));

// Cut middleware/auth's transitive pull on the full schema barrel (via the
// MFA gate). The gate itself is covered by aiToolMfaGate.routeParity.contract.test.ts.
vi.mock('../middleware/auth', () => ({ hasSatisfiedMfa: () => true }));
vi.mock('../db/schema/patches', () => ({
  patchPolicies: {
    id: 'patchPolicies.id',
    partnerId: 'patchPolicies.partnerId',
    kind: 'patchPolicies.kind',
    name: 'patchPolicies.name',
    enabled: 'patchPolicies.enabled',
    autoApprove: 'patchPolicies.autoApprove',
    ringOrder: 'patchPolicies.ringOrder',
    createdAt: 'patchPolicies.createdAt',
    description: 'patchPolicies.description',
    deferralDays: 'patchPolicies.deferralDays',
    deadlineDays: 'patchPolicies.deadlineDays',
    gracePeriodHours: 'patchPolicies.gracePeriodHours',
    categories: 'patchPolicies.categories',
    excludeCategories: 'patchPolicies.excludeCategories',
  },
}));
vi.mock('../db/schema/softwarePolicies', () => ({ softwarePolicies: {} }));
// Cut the audit helper's transitive pull on the full schema barrel (#3543).
// Audit-fan-out behaviour is covered by aiToolsPolicyPrereqs.softwarePolicyAudit.test.ts.
vi.mock('./aiToolsSoftwarePolicyAudit', () => ({
  auditSoftwarePolicyToolEvent: vi.fn(),
  summarizeEnforcementChange: vi.fn(() => ({})),
  remediationOptionsArmsAutoInstall: vi.fn(() => false),
  AI_AUTO_INSTALL_REFUSAL_MESSAGE: 'AI_AUTO_INSTALL_REFUSAL_MESSAGE (mocked)',
}));
vi.mock('../db/schema/peripheralControl', () => ({ peripheralPolicies: {} }));
vi.mock('../db/schema/backup', () => ({ backupConfigs: {}, backupProfiles: {} }));
vi.mock('./backupStorageCredentialHistory', () => ({ recordCredentialChange: recordCredentialChangeMock }));

import { registerPolicyPrereqTools } from './aiToolsPolicyPrereqs';

const PARTNER_ID = '00000000-0000-0000-0000-000000000001';
const RING_ID = '22222222-2222-2222-2222-222222222222';
const ORG_ID = '33333333-3333-3333-3333-333333333333';
const BACKUP_CONFIG_ID = '44444444-4444-4444-4444-444444444444';

function makeAuth() {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    scope: 'partner',
    partnerId: PARTNER_ID,
    partnerOrgAccess: 'all',
    orgId: null,
    accessibleOrgIds: [],
    canAccessOrg: () => false,
    orgCondition: () => undefined,
  } as any;
}

function getTool() {
  const tools = new Map<string, any>();
  registerPolicyPrereqTools(tools);
  const tool = tools.get('manage_update_rings');
  if (!tool) throw new Error('manage_update_rings tool not registered');
  return tool;
}

function getBackupConfigsTool() {
  const tools = new Map<string, any>();
  registerPolicyPrereqTools(tools);
  const tool = tools.get('manage_backup_configs');
  if (!tool) throw new Error('manage_backup_configs tool not registered');
  return tool;
}

function getToolByName(name: string) {
  const tools = new Map<string, any>();
  registerPolicyPrereqTools(tools);
  const tool = tools.get(name);
  if (!tool) throw new Error(`${name} tool not registered`);
  return tool;
}

// A partner tech reachable to TWO orgs with no anchored auth.orgId — the
// shape that silently picked accessibleOrgIds[0] before the #6667 fix.
function makeMultiOrgAuth() {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    scope: 'partner',
    partnerId: PARTNER_ID,
    partnerOrgAccess: 'selected',
    orgId: null,
    accessibleOrgIds: [ORG_ID, 'org-2'],
    canAccessOrg: (id: string) => id === ORG_ID || id === 'org-2',
    orgCondition: () => undefined,
  } as any;
}

function makeOrgAuth() {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    scope: 'organization',
    partnerId: null,
    orgId: ORG_ID,
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: () => true,
    orgCondition: () => undefined,
  } as any;
}

function mockInsertReturns(row: Record<string, unknown>) {
  insertMock.mockReturnValue({
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([row]),
    }),
  });
}

function mockSelectReturns(row: Record<string, unknown> | undefined) {
  const rows = row ? [row] : [];
  const forUpdate = vi.fn().mockResolvedValue(rows);
  selectMock.mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn(() => Object.assign(Promise.resolve(rows), { for: forUpdate })),
      }),
    }),
  });
  return forUpdate;
}

function mockUpdate() {
  updateMock.mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
  });
}

describe('manage_update_rings autoApprove fail-closed write boundary (#1317)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects create with autoApprove { enabled: true, severities: [] } and does NOT write', async () => {
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'Ring A',
        autoApprove: { enabled: true, severities: [] },
      },
      makeAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/at least one severity/i);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('rejects create with autoApprove { enabled: true } (severities missing)', async () => {
    const tool = getTool();
    const output = await tool.handler(
      { action: 'create', name: 'Ring A', autoApprove: { enabled: true } },
      makeAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/at least one severity/i);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('rejects update with autoApprove { enabled: true, severities: [] } and does NOT write', async () => {
    mockSelectReturns({ id: RING_ID, partnerId: PARTNER_ID, name: 'Ring A', kind: 'ring' });
    mockUpdate();
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'update',
        ringId: RING_ID,
        autoApprove: { enabled: true, severities: [] },
      },
      makeAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/at least one severity/i);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('accepts create with an enabled rule that lists at least one severity', async () => {
    mockInsertReturns({ id: RING_ID, name: 'Ring A' });
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'Ring A',
        autoApprove: { enabled: true, severities: ['critical', 'important'] },
      },
      makeAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.success).toBe(true);
    expect(parsed.ringId).toBe(RING_ID);
    expect(insertMock).toHaveBeenCalledTimes(1);
    // The normalized autoApprove (with defaults filled) is what gets written.
    const written = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(written.autoApprove).toMatchObject({
      enabled: true,
      severities: ['critical', 'important'],
      deferralDays: 0,
    });
  });

  it('accepts create with a disabled rule and empty severities (auto-approve nothing)', async () => {
    mockInsertReturns({ id: RING_ID, name: 'Ring A' });
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'Ring A',
        autoApprove: { enabled: false, severities: [] },
      },
      makeAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    expect(insertMock).toHaveBeenCalledTimes(1);
    const written = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(written.autoApprove).toMatchObject({ enabled: false, severities: [] });
  });

  it('defaults autoApprove to {} when omitted on create', async () => {
    mockInsertReturns({ id: RING_ID, name: 'Ring A' });
    const tool = getTool();
    const output = await tool.handler(
      { action: 'create', name: 'Ring A' },
      makeAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const written = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(written.autoApprove).toEqual({});
  });

  it('rejects create with an unknown severity value', async () => {
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'Ring A',
        autoApprove: { enabled: true, severities: ['catastrophic'] },
      },
      makeAuth()
    );

    expect(JSON.parse(output).error).toBeTruthy();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('accepts a valid enabled update and writes the normalized autoApprove', async () => {
    mockSelectReturns({ id: RING_ID, partnerId: PARTNER_ID, name: 'Ring A', kind: 'ring' });
    mockUpdate();
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'update',
        ringId: RING_ID,
        autoApprove: { enabled: true, severities: ['low'] },
      },
      makeAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    expect(updateMock).toHaveBeenCalledTimes(1);
    const setArg = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(setArg.autoApprove).toMatchObject({ enabled: true, severities: ['low'] });
  });

  it('update with an old-shape autoApprove preserves the stored third-party opt-in (merge, not replace)', async () => {
    // The model routinely writes partial objects for fields it wasn't asked
    // about — an omitted thirdPartyApps must not reset the ring's opt-in.
    mockSelectReturns({
      id: RING_ID,
      partnerId: PARTNER_ID,
      name: 'Ring A',
      kind: 'ring',
      autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0, thirdPartyApps: true, thirdPartyDeferralDays: 12 },
    });
    mockUpdate();
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'update',
        ringId: RING_ID,
        autoApprove: { enabled: true, severities: ['low'] },
      },
      makeAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const setArg = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(setArg.autoApprove).toEqual({
      enabled: true,
      severities: ['low'],
      deferralDays: 0,
      thirdPartyApps: true,
      thirdPartyDeferralDays: 12,
      autoApproveUnrated: false,
    });
  });

  it('rejects create and other actions for org-scope callers', async () => {
    const tool = getTool();
    const orgAuth = {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: '11111111-1111-1111-1111-111111111111',
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: () => true,
      orgCondition: () => undefined,
    } as any;

    for (const action of ['list', 'get', 'create', 'update']) {
      const output = await tool.handler({ action, ringId: RING_ID, name: 'X' }, orgAuth);
      const parsed = JSON.parse(output);
      expect(parsed.error).toMatch(/partner scope/i);
    }
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('create writes partnerId (not orgId) when called with partner scope', async () => {
    mockInsertReturns({ id: RING_ID, name: 'Ring B' });
    const tool = getTool();
    const output = await tool.handler(
      { action: 'create', name: 'Ring B' },
      makeAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const written = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(written.partnerId).toBe(PARTNER_ID);
    expect(written.orgId).toBeUndefined();
  });

  it('manage_update_rings create accepts a third-party-only autoApprove', async () => {
    mockInsertReturns({ id: RING_ID, name: 'Ring A' });
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'Ring A',
        autoApprove: { enabled: true, severities: [], thirdPartyApps: true },
      },
      makeAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toBeUndefined();
    expect(parsed.success).toBe(true);
    expect(insertMock).toHaveBeenCalledTimes(1);
    const written = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(written.autoApprove).toMatchObject({
      enabled: true,
      severities: [],
      thirdPartyApps: true,
    });
  });

  it('manage_update_rings create/update ignore a sources input and never write the column', async () => {
    mockInsertReturns({ id: RING_ID, name: 'Ring A' });
    const tool = getTool();
    const createOutput = await tool.handler(
      { action: 'create', name: 'Ring A', sources: ['os'] },
      makeAuth()
    );
    expect(JSON.parse(createOutput).success).toBe(true);
    const createdValues = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(createdValues).not.toHaveProperty('sources');

    vi.clearAllMocks();
    mockSelectReturns({ id: RING_ID, partnerId: PARTNER_ID, name: 'Ring A', kind: 'ring' });
    mockUpdate();
    const updateOutput = await tool.handler(
      { action: 'update', ringId: RING_ID, sources: ['os'] },
      makeAuth()
    );
    expect(JSON.parse(updateOutput).success).toBe(true);
    const updatedValues = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(updatedValues).not.toHaveProperty('sources');
  });

  it('manage_update_rings still rejects enabled with no severities and no thirdPartyApps', async () => {
    const tool = getTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'Ring A',
        autoApprove: { enabled: true, severities: [] },
      },
      makeAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/severity|third-party/i);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('manage_update_rings get returns ring rows without a sources key (column dropped, #3151)', async () => {
    mockSelectReturns({
      id: RING_ID,
      partnerId: PARTNER_ID,
      name: 'Ring A',
      kind: 'ring',
    });
    const tool = getTool();
    const output = await tool.handler({ action: 'get', ringId: RING_ID }, makeAuth());

    const parsed = JSON.parse(output);
    expect(parsed.ring).toBeDefined();
    expect(parsed.ring).not.toHaveProperty('sources');
    expect(parsed.ring.id).toBe(RING_ID);
  });

  it('manage_update_rings get returns the ring appRules (#8184) — full-row read', async () => {
    const rules = [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }];
    mockSelectReturns({ id: RING_ID, partnerId: PARTNER_ID, name: 'Ring A', kind: 'ring', appRules: rules });
    const tool = getTool();
    const output = await tool.handler({ action: 'get', ringId: RING_ID }, makeAuth());

    // No explicit projection: a future one must remember app_rules.
    expect(selectMock.mock.calls[0]).toEqual([]);
    expect(JSON.parse(output).ring.appRules).toEqual(rules);
  });

  it('manage_update_rings create/update persist appRules (#8184)', async () => {
    const appRules = [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }];
    mockInsertReturns({ id: RING_ID, name: 'Ring A' });
    const tool = getTool();
    const createOutput = await tool.handler({ action: 'create', name: 'Ring A', appRules }, makeAuth());
    expect(JSON.parse(createOutput).success).toBe(true);
    const createdValues = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(createdValues.appRules).toEqual(appRules);

    vi.clearAllMocks();
    mockSelectReturns({ id: RING_ID, partnerId: PARTNER_ID, name: 'Ring A', kind: 'ring' });
    mockUpdate();
    const updateOutput = await tool.handler({ action: 'update', ringId: RING_ID, name: 'Ring B', appRules }, makeAuth());
    expect(JSON.parse(updateOutput).success).toBe(true);
    const updatedValues = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(updatedValues.appRules).toEqual(appRules);
  });

  it('manage_update_rings update omitting appRules leaves the column untouched (#8184)', async () => {
    mockSelectReturns({ id: RING_ID, partnerId: PARTNER_ID, name: 'Ring A', kind: 'ring' });
    mockUpdate();
    const tool = getTool();
    const out = await tool.handler({ action: 'update', ringId: RING_ID, name: 'Ring B' }, makeAuth());
    expect(JSON.parse(out).success).toBe(true);
    expect(updateMock.mock.results[0]!.value.set.mock.calls[0][0]).not.toHaveProperty('appRules');
  });

  it('manage_update_rings rejects duplicate appRules on create and update (#8184)', async () => {
    vi.clearAllMocks();
    const appRules = [
      { source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' },
      { source: 'custom', packageId: 'mozilla.firefox', action: 'block' }
    ];
    const tool = getTool();
    const createOutput = await tool.handler({ action: 'create', name: 'Ring A', appRules }, makeAuth());
    expect(JSON.parse(createOutput).error).toMatch(/duplicate application rule/i);
    expect(insertMock).not.toHaveBeenCalled();

    mockSelectReturns({ id: RING_ID, partnerId: PARTNER_ID, name: 'Ring A', kind: 'ring' });
    const updateOutput = await tool.handler({ action: 'update', ringId: RING_ID, appRules }, makeAuth());
    expect(JSON.parse(updateOutput).error).toMatch(/duplicate application rule/i);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

// manage_backup_configs used to write `providerConfig` straight to the DB,
// bypassing the REST routes' S3 endpoint validation entirely — the one
// remaining save-time hole in Sentry BREEZE-P. These tests cover routing it
// through the same validateS3Details helper the REST routes use.
describe('manage_backup_configs S3 endpoint validation (Sentry BREEZE-P residual gap)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects create with a genuinely malformed S3 endpoint and does NOT write', async () => {
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'S3 backup',
        type: 'file',
        provider: 's3',
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'not a valid url with spaces',
        },
      },
      makeOrgAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/not a valid URL/i);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('persists the normalized endpoint on create, not the raw scheme-less value', async () => {
    mockInsertReturns({ id: BACKUP_CONFIG_ID, name: 'S3 backup' });
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'S3 backup',
        type: 'file',
        provider: 's3',
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'minio.internal.example.com:9000',
        },
      },
      makeOrgAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const written = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(written.providerConfig.endpoint).toBe('https://minio.internal.example.com:9000/');
  });

  it('does not persist a blank endpoint string on create (Sentry BREEZE-P gap (b))', async () => {
    mockInsertReturns({ id: BACKUP_CONFIG_ID, name: 'S3 backup' });
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action: 'create',
        name: 'S3 backup',
        type: 'file',
        provider: 's3',
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: '',
        },
      },
      makeOrgAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const written = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(written.providerConfig).not.toHaveProperty('endpoint');
  });

  it('rejects update with a malformed S3 endpoint and does NOT write', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: { bucket: 'backups', region: 'us-east-1' },
    });
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action: 'update',
        configId: BACKUP_CONFIG_ID,
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'not a valid url with spaces',
        },
      },
      makeOrgAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/not a valid URL/i);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('persists the normalized endpoint on update, not the raw scheme-less value', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: { bucket: 'backups', region: 'us-east-1' },
    });
    mockUpdate();
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action: 'update',
        configId: BACKUP_CONFIG_ID,
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: 'secret',
          endpoint: 'minio.internal.example.com:9000',
        },
      },
      makeOrgAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const setArg = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(setArg.providerConfig.endpoint).toBe('https://minio.internal.example.com:9000/');
  });

  // #7081: the destination key prefix goes through the same validation and
  // normalization as the REST routes.
  describe('destination key prefix (#7081)', () => {
    const s3Config = { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' };
    const stored = {
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: { bucket: 'backups', region: 'us-east-1' },
    };

    it('rejects create with a reserved prefix and does NOT write', async () => {
      const output = await getBackupConfigsTool().handler(
        { action: 'create', name: 'S3 backup', type: 'file', provider: 's3', providerConfig: { ...s3Config, prefix: 'snapshots' } },
        makeOrgAuth()
      );
      expect(JSON.parse(output).error).toBe('Invalid key prefix: must not contain a "snapshots" segment');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('stores the normalized prefix on create', async () => {
      mockInsertReturns({ id: BACKUP_CONFIG_ID, name: 'S3 backup' });
      const output = await getBackupConfigsTool().handler(
        { action: 'create', name: 'S3 backup', type: 'file', provider: 's3', providerConfig: { ...s3Config, prefix: '/acme/' } },
        makeOrgAuth()
      );
      expect(JSON.parse(output).success).toBe(true);
      expect(insertMock.mock.results[0]!.value.values.mock.calls[0][0].providerConfig.prefix).toBe('acme');
    });

    it('rejects update with a reserved prefix and does NOT write', async () => {
      mockSelectReturns(stored);
      const output = await getBackupConfigsTool().handler(
        { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { ...s3Config, prefix: 'snapshots' } },
        makeOrgAuth()
      );
      expect(JSON.parse(output).error).toMatch(/Invalid key prefix/);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('accepts an update that leaves an invalid stored prefix unchanged', async () => {
      mockSelectReturns({ ...stored, providerConfig: { ...stored.providerConfig, prefix: 'Acme Corp' } });
      mockUpdate();
      const output = await getBackupConfigsTool().handler(
        { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { ...s3Config, prefix: 'Acme Corp' } },
        makeOrgAuth()
      );
      expect(JSON.parse(output).success).toBe(true);
      expect(updateMock.mock.results[0]!.value.set.mock.calls[0][0].providerConfig.prefix).toBe('Acme Corp');
    });

    it('stores the normalized prefix on update, and drops an empty one', async () => {
      mockSelectReturns(stored);
      mockUpdate();
      const output = await getBackupConfigsTool().handler(
        { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { ...s3Config, prefix: '/acme/' } },
        makeOrgAuth()
      );
      expect(JSON.parse(output).success).toBe(true);
      expect(updateMock.mock.results[0]!.value.set.mock.calls[0][0].providerConfig.prefix).toBe('acme');

      vi.clearAllMocks();
      mockSelectReturns(stored);
      mockUpdate();
      const second = await getBackupConfigsTool().handler(
        { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { ...s3Config, prefix: '/' } },
        makeOrgAuth()
      );
      expect(JSON.parse(second).success).toBe(true);
      expect(updateMock.mock.results[0]!.value.set.mock.calls[0][0].providerConfig).not.toHaveProperty('prefix');
    });
  });

  // Site-ceiling gate contract §3/finding 2: this AI-tool write is a second
  // (non-route) write path to backup_configs and needs its own bump.
  it('bumps approvalGeneration on update (site-ceiling gate contract §3)', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: { bucket: 'backups', region: 'us-east-1' },
    });
    mockUpdate();
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, name: 'Renamed backup' },
      makeOrgAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const setArg = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(setArg.approvalGeneration).toBeDefined();
  });

  it('refuses an update to a backup config of the Quick Support org and writes nothing', async () => {
    const { managedOrgRefusal } = await import('./unassignedPool/protectedOrg');
    vi.mocked(managedOrgRefusal).mockResolvedValueOnce({
      error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
      code: 'ORG_PROTECTED',
    });
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: { bucket: 'backups', region: 'us-east-1' },
    });
    mockUpdate();
    const output = await getBackupConfigsTool().handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { bucket: 'elsewhere', region: 'us-east-1' } },
      makeOrgAuth()
    );

    expect(JSON.parse(output)).toMatchObject({ code: 'ORG_PROTECTED' });
    expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_ID);
    expect(updateMock).not.toHaveBeenCalled();
  });

  // An endpoint-only (or bucket-only) update used to replace providerConfig
  // wholesale, so any stored field the caller didn't mention was silently
  // deleted — including accessKey/secretKey. These pin the merge-preserve fix.
  it('preserves the stored access/secret key on an update that only changes the bucket', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: {
        bucket: 'old-bucket', region: 'us-east-1', accessKey: 'stored-access-key', secretKey: 'stored-secret-key',
      },
    });
    mockUpdate();
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { bucket: 'new-bucket', region: 'us-east-1' } },
      makeOrgAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const setArg = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(setArg.providerConfig.bucket).toBe('new-bucket');
    expect(setArg.providerConfig.accessKey).toBe('stored-access-key');
    expect(setArg.providerConfig.secretKey).toBe('stored-secret-key');
  });

  // Same origin-binding contract as credentialOriginBinding.ts, applied to the
  // AI-tool write path: a stored key must not be carried forward across an S3
  // endpoint change without being re-entered.
  it('refuses an S3 endpoint change that would carry the stored access/secret key to the new endpoint', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: {
        bucket: 'backups', region: 'us-east-1', accessKey: 'stored-access-key', secretKey: 'stored-secret-key',
        endpoint: 'https://storage.example.com',
      },
    });
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action: 'update',
        configId: BACKUP_CONFIG_ID,
        providerConfig: { bucket: 'backups', region: 'us-east-1', endpoint: 'https://other-origin.example' },
      },
      makeOrgAuth()
    );

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/re-entering the access key and secret key/i);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('allows an S3 endpoint change when a fresh access/secret key is supplied', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: {
        bucket: 'backups', region: 'us-east-1', accessKey: 'stored-access-key', secretKey: 'stored-secret-key',
        endpoint: 'https://storage.example.com',
      },
    });
    mockUpdate();
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action: 'update',
        configId: BACKUP_CONFIG_ID,
        providerConfig: {
          bucket: 'backups', region: 'us-east-1', endpoint: 'https://other-origin.example',
          accessKey: 'fresh-access-key', secretKey: 'fresh-secret-key',
        },
      },
      makeOrgAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const setArg = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
    expect(setArg.providerConfig.endpoint).toBe('https://other-origin.example/');
    expect(setArg.providerConfig.accessKey).toBe('fresh-access-key');
    expect(setArg.providerConfig.secretKey).toBe('fresh-secret-key');
  });
  it('get omits the stored provider credentials from the result', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      orgId: ORG_ID,
      name: 'S3 backup',
      provider: 's3',
      encryption: true,
      providerConfig: {
        bucket: 'backups', region: 'us-east-1', accessKey: 'stored-access-key', secretKey: 'stored-secret-key',
      },
    });
    const tool = getBackupConfigsTool();
    const output = await tool.handler({ action: 'get', configId: BACKUP_CONFIG_ID }, makeOrgAuth());

    expect(output).not.toContain('stored-access-key');
    expect(output).not.toContain('stored-secret-key');
    const parsed = JSON.parse(output);
    expect(parsed.config).toMatchObject({ id: BACKUP_CONFIG_ID, name: 'S3 backup', encryption: true });
    expect(parsed.config.providerConfig).toMatchObject({ bucket: 'backups', region: 'us-east-1' });
  });
});

/**
 * `ownerScope: 'partner'` creates a template that applies to EVERY org under
 * the partner, while the tool's RBAC entry only asks for `policies.write` —
 * org-level authority. `canManagePartnerWidePolicies` is the sole thing
 * separating the two, and until #2814 registered these tools nothing could
 * reach the branch, so nothing covered it.
 */
describe('manage_software_policies partner-wide create gate (#2126)', () => {
  beforeEach(() => {
    insertMock.mockReset();
    updateMock.mockReset();
    selectMock.mockReset();
  });

  function getSoftwarePoliciesTool() {
    const tools = new Map<string, any>();
    registerPolicyPrereqTools(tools);
    const tool = tools.get('manage_software_policies');
    if (!tool) throw new Error('manage_software_policies tool not registered');
    return tool;
  }

  const CREATE_INPUT = {
    action: 'create',
    ownerScope: 'partner',
    name: 'Partner Blocklist',
    mode: 'blocklist',
  };

  it('REFUSES a partner-scoped caller without full org access, and writes nothing', async () => {
    const auth = { ...makeAuth(), partnerOrgAccess: 'subset' };
    const output = await getSoftwarePoliciesTool().handler(CREATE_INPUT, auth);

    expect(JSON.parse(output).error).toMatch(/full partner org access/);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('REFUSES an org-scoped caller, and writes nothing', async () => {
    const output = await getSoftwarePoliciesTool().handler(CREATE_INPUT, makeOrgAuth());

    // Asserted on the specific refusal so this cannot pass on an unrelated
    // validation error (missing name/mode) once the gate is gone.
    expect(JSON.parse(output).error).toMatch(/require partner scope/);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('ALLOWS partnerOrgAccess "all" and writes partnerId, never orgId', async () => {
    mockInsertReturns({ id: 'policy-1', name: 'Partner Blocklist', partnerId: PARTNER_ID, orgId: null });
    const auth = { ...makeAuth(), partnerOrgAccess: 'all' };

    const output = await getSoftwarePoliciesTool().handler(CREATE_INPUT, auth);

    expect(JSON.parse(output).error).toBeUndefined();
    const values = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(values.partnerId).toBe(PARTNER_ID);
    expect(values.orgId).toBeNull();
  });

  it('defaults to org ownership when ownerScope is omitted', async () => {
    mockInsertReturns({ id: 'policy-2', name: 'Org Blocklist', orgId: ORG_ID, partnerId: null });

    const output = await getSoftwarePoliciesTool().handler(
      { action: 'create', name: 'Org Blocklist', mode: 'blocklist' },
      makeOrgAuth()
    );

    expect(JSON.parse(output).error).toBeUndefined();
    const values = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    expect(values.orgId).toBe(ORG_ID);
    expect(values.partnerId).toBeNull();
  });
});

/**
 * `manage_peripheral_policies` had no handler coverage at all despite becoming
 * reachable from AI/MCP for the first time in #2814. It also carries the
 * `action_type` rename — the tool takes `action_type` because `action` is the
 * multiplexer — and a silently dropped rename would create the policy with a
 * default enforcement mode while still reporting success.
 */
describe('manage_peripheral_policies create (#2814 — first reachable)', () => {
  beforeEach(() => {
    insertMock.mockReset();
    updateMock.mockReset();
    selectMock.mockReset();
  });

  function getPeripheralPoliciesTool() {
    const tools = new Map<string, any>();
    registerPolicyPrereqTools(tools);
    const tool = tools.get('manage_peripheral_policies');
    if (!tool) throw new Error('manage_peripheral_policies tool not registered');
    return tool;
  }

  it('maps action_type onto the `action` column and scopes the row to the org', async () => {
    mockInsertReturns({ id: 'peripheral-1', name: 'Block USB storage' });

    const output = await getPeripheralPoliciesTool().handler(
      {
        action: 'create',
        name: 'Block USB storage',
        deviceClass: 'storage',
        action_type: 'block',
      },
      makeOrgAuth()
    );

    expect(JSON.parse(output).success).toBe(true);
    const values = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
    // The rename is the whole point: `action` must carry the enforcement mode,
    // never the 'create' multiplexer value.
    expect(values.action).toBe('block');
    expect(values.deviceClass).toBe('storage');
    expect(values.orgId).toBe(ORG_ID);
    expect(schedulePolicyDevicesMock).toHaveBeenCalledWith(['device-1'], 'ai-prereq-create');
  });

  it('refuses to create without action_type rather than defaulting the enforcement mode', async () => {
    const output = await getPeripheralPoliciesTool().handler(
      { action: 'create', name: 'Incomplete', deviceClass: 'storage' },
      makeOrgAuth()
    );

    expect(JSON.parse(output).error).toMatch(/action_type is required/);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('refuses to create without an org context', async () => {
    const output = await getPeripheralPoliciesTool().handler(
      { action: 'create', name: 'No org', deviceClass: 'storage', action_type: 'block' },
      makeAuth()
    );

    // #6667: the write org is now resolved via the shared
    // resolveWritableToolOrgId, whose final fallback message differs slightly
    // from the tool's own former literal, but the outcome (refuse + no write)
    // is unchanged.
    expect(JSON.parse(output).error).toMatch(/orgId is required/);
    expect(insertMock).not.toHaveBeenCalled();
  });
});

describe('write-org resolution for org-owning creates (#6667)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolvePolicyDeviceIdsMock.mockResolvedValue(['device-1']);
    schedulePolicyDevicesMock.mockResolvedValue(['job-1']);
  });

  describe('manage_software_policies:create', () => {
    const INPUT = { action: 'create', name: 'Blocklist', mode: 'blocklist' };

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      const output = await getToolByName('manage_software_policies').handler(INPUT, makeMultiOrgAuth());
      expect(JSON.parse(output).error).toBe('orgId is required: you have access to multiple organizations');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the insert', async () => {
      mockInsertReturns({ id: 'sp-1', name: 'Blocklist', orgId: 'org-2', partnerId: null });
      const output = await getToolByName('manage_software_policies').handler(
        { ...INPUT, orgId: 'org-2' },
        makeMultiOrgAuth(),
      );
      const parsed = JSON.parse(output);
      expect(parsed.success).toBe(true);
      const values = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
      expect(values.orgId).toBe('org-2');
    });
  });

  describe('manage_peripheral_policies:create', () => {
    const INPUT = { action: 'create', name: 'USB block', deviceClass: 'storage', action_type: 'block' };

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      const output = await getToolByName('manage_peripheral_policies').handler(INPUT, makeMultiOrgAuth());
      expect(JSON.parse(output).error).toBe('orgId is required: you have access to multiple organizations');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the insert', async () => {
      mockInsertReturns({ id: 'pp-1', name: 'USB block', orgId: 'org-2' });
      const output = await getToolByName('manage_peripheral_policies').handler(
        { ...INPUT, orgId: 'org-2' },
        makeMultiOrgAuth(),
      );
      const parsed = JSON.parse(output);
      expect(parsed.success).toBe(true);
      const values = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
      expect(values.orgId).toBe('org-2');
    });
  });

  describe('manage_backup_profiles:create', () => {
    const INPUT = {
      action: 'create',
      name: 'Files profile',
      selections: { file: { enabled: true, paths: ['/data'] } },
    };

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      const output = await getToolByName('manage_backup_profiles').handler(INPUT, makeMultiOrgAuth());
      expect(JSON.parse(output).error).toBe('orgId is required: you have access to multiple organizations');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the insert', async () => {
      mockInsertReturns({ id: 'bp-1', orgId: 'org-2', partnerId: null });
      const output = await getToolByName('manage_backup_profiles').handler(
        { ...INPUT, orgId: 'org-2' },
        makeMultiOrgAuth(),
      );
      const parsed = JSON.parse(output);
      expect(parsed.success).toBe(true);
      const values = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
      expect(values.orgId).toBe('org-2');
    });
  });

  // W03 quorum QW6 (#6757): an approver sees only the new values, so the
  // update returns what it replaced — undoable from the transcript.
  describe('manage_backup_profiles:update returns the previous state', () => {
    it('includes previous name, description, selections and isActive', async () => {
      const existing = {
        id: 'bp-1', orgId: ORG_ID, partnerId: null, name: 'Old', description: 'before',
        selections: { file: { enabled: true, paths: ['/data', '/home'] } }, isActive: true,
      };
      mockSelectReturns(existing);
      updateMock.mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...existing, selections: { file: { enabled: true, paths: ['/data'] } } }]),
          }),
        }),
      });
      const parsed = JSON.parse(await getToolByName('manage_backup_profiles').handler(
        { action: 'update', profileId: 'bp-1', selections: { file: { enabled: true, paths: ['/data'] } } },
        makeAuth(),
      ));
      expect(parsed.success).toBe(true);
      expect(parsed.previous).toEqual({
        name: 'Old', description: 'before', selections: { file: { enabled: true, paths: ['/data', '/home'] } }, isActive: true,
      });
    });
  });

  describe('manage_backup_configs:create', () => {
    const INPUT = {
      action: 'create',
      name: 'Local backup',
      type: 'file',
      provider: 'local',
      providerConfig: { path: '/backups' },
    };

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      const output = await getBackupConfigsTool().handler(INPUT, makeMultiOrgAuth());
      expect(JSON.parse(output).error).toBe('orgId is required: you have access to multiple organizations');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the insert', async () => {
      mockInsertReturns({ id: BACKUP_CONFIG_ID, name: 'Local backup' });
      const output = await getBackupConfigsTool().handler(
        { ...INPUT, orgId: 'org-2' },
        makeMultiOrgAuth(),
      );
      const parsed = JSON.parse(output);
      expect(parsed.success).toBe(true);
      const values = insertMock.mock.results[0]!.value.values.mock.calls[0][0];
      expect(values.orgId).toBe('org-2');
    });
  });
});

describe('manage_backup_configs refuses destination values in the stored encrypted format', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['create', 'update'] as const)('%s', async (action) => {
    const { encryptSecret } = await import('./secretCrypto');
    const tool = getBackupConfigsTool();
    const output = await tool.handler(
      {
        action,
        configId: BACKUP_CONFIG_ID,
        name: 'S3 backup',
        type: 'file',
        provider: 's3',
        providerConfig: {
          bucket: 'backups',
          region: 'us-east-1',
          accessKey: 'key',
          secretKey: encryptSecret('sealed-elsewhere'),
        },
      },
      makeOrgAuth()
    );

    expect(JSON.parse(output).error).toMatch(/internal encrypted format/);
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('manage_backup_configs get masks every destination credential', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows whether each credential is set, never its value', async () => {
    mockSelectReturns({
      id: BACKUP_CONFIG_ID,
      name: 'S3 backup',
      provider: 's3',
      providerConfig: {
        bucket: 'backups',
        region: 'us-east-1',
        accessKey: 'AKIA-PLAIN',
        secretKey: 'plain-secret',
        sessionToken: 'plain-session',
        secretAccessKey: 'plain-legacy-secret',
      },
    });
    const output = await getBackupConfigsTool().handler({ action: 'get', configId: BACKUP_CONFIG_ID }, makeOrgAuth());

    const parsed = JSON.parse(output);
    expect(parsed.config.providerConfig.bucket).toBe('backups');
    expect(parsed.config.providerConfig.sessionToken).toEqual({ redacted: true, hasSecret: true, masked: '********' });
    expect(output).not.toMatch(/AKIA-PLAIN|plain-secret|plain-session|plain-legacy-secret/);
  });
});

describe('manage_backup_configs storage key history', () => {
  const S3 = { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('records the key of a destination it creates', async () => {
    mockInsertReturns({ id: BACKUP_CONFIG_ID, name: 'S3 backup', provider: 's3', providerConfig: S3 });
    const output = await getBackupConfigsTool().handler(
      { action: 'create', name: 'S3 backup', type: 'file', provider: 's3', providerConfig: S3 },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).success).toBe(true);
    expect(recordCredentialChangeMock).toHaveBeenCalledWith({
      orgId: ORG_ID,
      configId: BACKUP_CONFIG_ID,
      previous: null,
      next: { provider: 's3', providerConfig: S3 },
    });
  });

  it('records a destination it changes, with its settings before and after', async () => {
    mockSelectReturns({ id: BACKUP_CONFIG_ID, orgId: ORG_ID, name: 'S3 backup', provider: 's3', providerConfig: S3 });
    mockUpdate();
    const output = await getBackupConfigsTool().handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { ...S3, accessKey: 'key2', secretKey: 'secret2' } },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).success).toBe(true);
    expect(recordCredentialChangeMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID,
      configId: BACKUP_CONFIG_ID,
      previous: { provider: 's3', providerConfig: S3 },
      next: { provider: 's3', providerConfig: expect.objectContaining({ accessKey: 'key2', secretKey: 'secret2' }) },
    }));
  });

  it('records nothing for a change that does not touch the destination', async () => {
    mockSelectReturns({ id: BACKUP_CONFIG_ID, orgId: ORG_ID, name: 'S3 backup', provider: 's3', providerConfig: S3 });
    mockUpdate();
    await getBackupConfigsTool().handler({ action: 'update', configId: BACKUP_CONFIG_ID, name: 'Renamed' }, makeOrgAuth());
    expect(recordCredentialChangeMock).not.toHaveBeenCalled();
  });
});

describe('manage_backup_configs writes a destination change and its key record together', () => {
  const S3 = { bucket: 'backups', region: 'us-east-1', accessKey: 'key', secretKey: 'secret' };

  beforeEach(() => {
    vi.clearAllMocks();
    txn.depth = 0;
    txn.log = [];
    recordCredentialChangeMock.mockImplementation(async () => { txn.log.push(`record:${txn.depth}`); });
  });

  it('locks the destination it reads and updates it in the same transaction as the key record', async () => {
    const forUpdate = mockSelectReturns({ id: BACKUP_CONFIG_ID, orgId: ORG_ID, name: 'S3 backup', provider: 's3', providerConfig: S3 });
    updateMock.mockImplementation(() => {
      txn.log.push(`update:${txn.depth}`);
      return { set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) };
    });
    await getBackupConfigsTool().handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { ...S3, accessKey: 'key2', secretKey: 'secret2' } },
      makeOrgAuth(),
    );
    expect(forUpdate).toHaveBeenCalledWith('update');
    expect(txn.log).toEqual(['update:1', 'record:1']);
  });

  it('creates a destination and records its key in one transaction', async () => {
    insertMock.mockImplementation(() => {
      txn.log.push(`insert:${txn.depth}`);
      return { values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: BACKUP_CONFIG_ID, name: 'S3', provider: 's3', providerConfig: S3 }]) }) };
    });
    await getBackupConfigsTool().handler(
      { action: 'create', name: 'S3 backup', type: 'file', provider: 's3', providerConfig: S3 },
      makeOrgAuth(),
    );
    expect(txn.log).toEqual(['insert:1', 'record:1']);
  });
});

describe('manage_software_policies update refuses a generated (security_agents) policy (#6960)', () => {
  beforeEach(() => {
    insertMock.mockReset();
    updateMock.mockReset();
    selectMock.mockReset();
  });

  it('returns the read-only refusal and writes nothing', async () => {
    mockSelectReturns({ id: 'policy-1', orgId: ORG_ID, partnerId: null, name: 'Security agents', managedByLinkId: 'link-1' });
    const output = await getToolByName('manage_software_policies').handler(
      { action: 'update', policyId: 'policy-1', name: 'Renamed' },
      makeOrgAuth(),
    );
    const parsed = JSON.parse(output);
    expect(parsed.code).toBe('managed_software_policy_read_only');
    expect(parsed.error).toMatch(/configuration policy/i);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('still updates an ordinary policy', async () => {
    mockSelectReturns({ id: 'policy-1', orgId: ORG_ID, partnerId: null, name: 'Ordinary', managedByLinkId: null });
    updateMock.mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'policy-1' }]) }) }) });
    const output = await getToolByName('manage_software_policies').handler(
      { action: 'update', policyId: 'policy-1', name: 'Renamed' },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).success).toBe(true);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });
});

describe('manage_backup_configs refuses local destinations on a network share', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['\\\\nas\\breeze', '//nas/breeze', '\\\\?\\UNC\\nas\\breeze', '\\\\?\\C:\\breeze', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\breeze'])('create refuses %s before writing', async (path) => {
    mockInsertReturns({ id: BACKUP_CONFIG_ID, name: 'NAS', provider: 'local', providerConfig: { path } });
    const output = await getBackupConfigsTool().handler(
      { action: 'create', name: 'NAS', type: 'file', provider: 'local', providerConfig: { path } },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).error).toMatch(/not supported/);
    expect(insertMock).not.toHaveBeenCalled();
    expect(recordCredentialChangeMock).not.toHaveBeenCalled();
  });

  it.each([[{ Path: '\\\\nas\\breeze' }], [{ PATH: '\\\\nas\\breeze' }], [{}]])('create refuses local settings %j', async (providerConfig) => {
    mockInsertReturns({ id: BACKUP_CONFIG_ID, name: 'NAS', provider: 'local', providerConfig });
    const output = await getBackupConfigsTool().handler(
      { action: 'create', name: 'NAS', type: 'file', provider: 'local', providerConfig },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).error).toBeTruthy();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('update refuses a differently spelled path key merged into a local destination', async () => {
    mockSelectReturns({ id: BACKUP_CONFIG_ID, orgId: ORG_ID, name: 'Disk', provider: 'local', providerConfig: { path: '/var/backups/breeze' } });
    mockUpdate();
    const output = await getBackupConfigsTool().handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { Path: '\\\\nas\\breeze' } },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).error).toBeTruthy();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('update refuses moving a local destination onto a share', async () => {
    mockSelectReturns({ id: BACKUP_CONFIG_ID, orgId: ORG_ID, name: 'Disk', provider: 'local', providerConfig: { path: '/var/backups/breeze' } });
    mockUpdate();
    const output = await getBackupConfigsTool().handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, providerConfig: { path: '\\\\nas\\breeze' } },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).error).toMatch(/not supported/);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('update refuses switching a destination to local on a share', async () => {
    mockSelectReturns({ id: BACKUP_CONFIG_ID, orgId: ORG_ID, name: 'S3', provider: 's3', providerConfig: { bucket: 'b', region: 'us-east-1' } });
    mockUpdate();
    const output = await getBackupConfigsTool().handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, provider: 'local', providerConfig: { path: '//nas/breeze' } },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).error).toMatch(/not supported/);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a rename of a saved share destination still saves', async () => {
    mockSelectReturns({ id: BACKUP_CONFIG_ID, orgId: ORG_ID, name: 'NAS', provider: 'local', providerConfig: { path: '\\\\nas\\breeze' } });
    mockUpdate();
    const output = await getBackupConfigsTool().handler(
      { action: 'update', configId: BACKUP_CONFIG_ID, name: 'NAS (retired)' },
      makeOrgAuth(),
    );
    expect(JSON.parse(output).success).toBe(true);
  });
});
