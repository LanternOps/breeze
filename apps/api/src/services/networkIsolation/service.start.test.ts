import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  device: {} as any, incident: {} as any, row: null as any, active: null as any, tombstone: null as any,
  writes: [] as any[], order: [] as string[], dispatch: vi.fn(), trust: vi.fn(), audit: vi.fn(),
  txDepth: 0, seal: vi.fn(), decrypt: vi.fn(), resolvePolicy: vi.fn(), auditRefused: vi.fn(),
}));
vi.mock('../../db', () => {
  const chain = (rows: () => unknown[]) => { const promise = Promise.resolve().then(rows); return { limit: () => Object.assign(promise, { for: () => promise }) }; };
  return {
    db: {
      select: () => ({ from: (table: any) => ({ where: () => chain(() => {
        const name = table[Symbol.for('drizzle:Name')];
        if (name === 'devices') return h.device ? [h.device] : [];
        if (name === 'organizations') return [{ partnerId: '44444444-4444-4444-8444-444444444444' }];
        if (name === 'incidents') return h.incident ? [h.incident] : [];
        return [];
      }) }) }),
      insert: (table: any) => ({ values: async (v: any) => { h.order.push(table[Symbol.for('drizzle:Name')]); h.writes.push(v); } }),
      update: () => ({ set: (v: any) => ({ where: async () => { h.writes.push(v); } }) }),
    },
    withDbAccessContext: async (_ctx: unknown, fn: () => unknown) => fn(),
    withDbTransaction: async (fn: () => unknown) => { h.txDepth++; try { return await fn(); } finally { h.txDepth--; } },
    runAfterDbContextCommit: vi.fn(),
  };
});
vi.mock('../../middleware/auth', () => ({ dbAccessContextFromAuth: () => ({ scope: 'organization' }) }));
vi.mock('../partnerTrust.commands', () => ({
  assertDeviceExecuteAllowed: (...args: unknown[]) => h.trust(...args),
  deviceExecuteAllowedForOrg: async () => true,
  TrustDeniedError: class extends Error {},
}));
vi.mock('../dispatchDeviceCommand', () => ({ dispatchDeviceCommand: (...args: unknown[]) => h.dispatch(...args) }));
vi.mock('../sensitiveCommandPayload', () => ({ encryptSensitivePayloadFields: (_type: string, payload: any) => ({ ...payload, ...(payload.breakGlassSecret ? { breakGlassSecret: `enc:${payload.breakGlassSecret}` } : {}) }) }));
vi.mock('../secretCrypto', () => ({ encryptSecret: (...args: unknown[]) => h.seal(...args), decryptSecret: (...args: unknown[]) => h.decrypt(...args) }));
vi.mock('../auditEvents', () => ({ writeRouteAudit: (...args: unknown[]) => h.audit(...args), requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }) }));
vi.mock('../featureConfigResolver', () => ({ resolveContainmentPolicy: (...args: unknown[]) => h.resolvePolicy(...args) }));
vi.mock('../executionTargetGating', () => ({ auditRefusedExecutionGroups: (...args: unknown[]) => h.auditRefused(...args) }));
vi.mock('./reconcile', () => ({ ISOLATION_SECRET_COLUMN: { table: 'device_network_isolations', column: 'break_glass_secret_enc', kind: 'text', aadBinding: 'row', description: 'Test' } }));
vi.mock('./episodeStore', async original => ({
  ...(await original<typeof import('./episodeStore')>()),
  findUnresolvedEpisode: async () => h.active,
  findUnconfirmedTombstone: async () => h.tombstone,
  listEpisodes: async () => h.row ? [h.row] : [],
  createEpisode: async (_tx: unknown, v: any) => {
    expect(h.txDepth).toBe(1); h.order.push('episode'); h.writes.push(v);
    h.row = { ...v, state: 'requested', desiredState: 'isolated', generation: 1, lastJournalSeq: 0,
      failureCode: null, releaseKind: null, releaseConfirmedAt: null, breakGlassAckSeq: null, lastAgentReport: null };
    return { ok: true, episode: h.row };
  },
  withEpisodeLock: async (_tx: unknown, id: string, fn: (row: any) => Promise<unknown>) => h.row?.id === id ? { found: true, value: await fn(h.row) } : { found: false },
  writeEpisodeSnapshot: async (_tx: unknown, _id: string, _prev: unknown, next: any) => { h.row = { ...h.row, ...next }; return true; },
}));
import { IsolationAllowlistError } from './allowlist';
import { allowlistReasonOf, startNetworkIsolation, releaseNetworkIsolation, extendNetworkIsolation, acknowledgeNetworkIsolation, getBreakGlassCodes, listDeviceIsolations } from './service';
import { TrustDeniedError } from '../partnerTrust.commands';
import type { AuthContext } from '../../middleware/auth';
const deviceId = '11111111-1111-4111-8111-111111111111';
const orgId = '22222222-2222-4222-8222-222222222222';
const isolationId = '33333333-3333-4333-8333-333333333333';
const auth = { user: { id: '55555555-5555-4555-8555-555555555555' }, canAccessOrg: (id: string) => id === orgId, canAccessSite: () => true } as unknown as AuthContext;
const input = { createIncident: { title: 'Containment investigation', severity: 'p2' as const }, reason: 'Investigation' };
const NO_EXTRAS = { extraAllow: [], revision: 'c1:defaults', refusedGroups: [] };
const WITH_EXTRAS = { extraAllow: [{ host: 'edr.example.test', proto: 'tcp', ports: [443], label: 'EDR cloud' }], revision: 'c1:policy', refusedGroups: [] };
function episode(extra: Record<string, unknown> = {}) {
  return { id: isolationId, deviceId, orgId, state: 'verified', desiredState: 'isolated', generation: 3, lastJournalSeq: 5,
    expiresAt: new Date(Date.now() + 3_600_000), breakGlassSecretEnc: 'enc:stored', breakGlassAckSeq: 2,
    lastAgentReport: { generation: 2 }, releaseConfirmedAt: null, failureCode: null, releaseKind: null, allowSnapshotRevision: null, appliedPolicyRevision: null, ...extra };
}
beforeEach(() => {
  vi.clearAllMocks(); vi.unstubAllEnvs();
  vi.stubEnv('NETWORK_ISOLATION_ENABLED', 'true'); vi.stubEnv('NETWORK_ISOLATION_ENABLED_PARTNER_IDS', undefined);
  vi.stubEnv('TURN_HOST', undefined); vi.stubEnv('TURN_TLS_HOST', undefined);
  h.device = { id: deviceId, orgId, siteId: 'site-1', osType: 'windows', agentVersion: '999.0.0', networkIsolationVersion: 1, networkIsolationReady: true, status: 'online', agentServerUrl: 'https://control.example.test' };
  h.incident = { id: '66666666-6666-4666-8666-666666666666', orgId, affectedDevices: [deviceId], status: 'detected' };
  h.row = null; h.active = null; h.tombstone = null; h.writes = []; h.order = [];
  h.resolvePolicy.mockReset(); h.resolvePolicy.mockResolvedValue(NO_EXTRAS);
  h.trust.mockResolvedValue(undefined); h.seal.mockReturnValue('enc:episode'); h.decrypt.mockReturnValue(Buffer.alloc(32, 8).toString('base64'));
  h.dispatch.mockImplementation(async (args) => { expect(h.txDepth).toBe(1); h.order.push('dispatch'); return { ok: true, command: { id: args.commandId }, delivery: 'queued_offline' }; });
});
describe('startNetworkIsolation', () => {
  it('creates incident, reversible action and row before dispatch in the same transaction', async () => {
    const before = Date.now(); const result = await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' });
    expect(result).not.toHaveProperty('error');
    expect(h.order).toEqual(['incidents', 'incident_actions', 'episode', 'dispatch']);
    expect(h.writes[0]).toMatchObject({ classification: 'manual_containment', affectedDevices: [deviceId] });
    expect(h.writes[1]).toMatchObject({ actionType: 'network_isolation', reversible: true });
    // The device and site it runs on are stored with the action, so who may see it does not depend on the command row.
    expect(h.writes[1].result).toMatchObject({ deviceId, siteId: 'site-1' });
    expect(h.row.expiresAt.getTime() - before).toBeGreaterThanOrEqual(72 * 3_600_000);
    expect(h.row.expiresAt.getTime() - before).toBeLessThan(72 * 3_600_000 + 1000);
    expect(h.seal).toHaveBeenCalledWith(expect.any(String), { aad: `device_network_isolations.break_glass_secret_enc:${h.row.id}` });
    expect(h.dispatch.mock.calls[0]![0]).toMatchObject({ expectedOrgId: orgId, deferDelivery: true, type: 'execute_containment', payload: { breakGlassSecret: expect.stringMatching(/^enc:/), parameters: { deadManSeconds: 0, generation: 1 } } });
    expect(result).toHaveProperty('episode.state', 'dispatched');
    expect(result).not.toHaveProperty('episode.breakGlassSecretEnc');
  });
  it.each([
    ['feature_disabled', () => vi.stubEnv('NETWORK_ISOLATION_ENABLED', 'false')],
    ['partner_not_enabled', () => vi.stubEnv('NETWORK_ISOLATION_ENABLED_PARTNER_IDS', '77777777-7777-4777-8777-777777777777')],
    ['agent_below_gate', () => { h.device.agentVersion = '1.0.0'; }],
    ['agent_below_gate', () => { h.device.networkIsolationVersion = 0; }],
    ['agent_not_ready', () => { h.device.networkIsolationReady = false; }],
    ['device_lifecycle', () => { h.device.status = 'quarantined'; }],
    ['unsupported_platform', () => { h.device.osType = 'unknown'; }],
    ['trust_restricted', () => h.trust.mockRejectedValue(new TrustDeniedError('TRUST_RESTRICTED', 'Restricted', deviceId, 'execute_containment'))],
    ['isolation_already_active', () => { h.active = episode(); }],
    ['isolation_unacknowledged', () => { h.active = episode({ state: 'released_locally' }); }],
    ['site_forbidden', () => { h.device.siteId = 'denied'; }],
    ['incident_mismatch', () => { h.incident.orgId = 'other'; }],
  ] as const)('refuses %s before dispatch', async (error, setup) => {
    setup();
    const caller = { ...auth, canAccessSite: (id: string | null) => id !== 'denied' } as AuthContext;
    const result = await startNetworkIsolation(caller, deviceId, { incidentId: h.incident.id, reason: 'Investigation' }, { requestedByKind: 'user' });
    expect(result).toEqual({ error });
    expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'device.isolation.refused', details: expect.objectContaining({ code: error }) }));
    expect(h.dispatch).not.toHaveBeenCalled();
  });
  it('refuses a closed incident and an incident not affecting this device', async () => {
    for (const patch of [{ status: 'closed' }, { status: 'detected', affectedDevices: [] }]) {
      Object.assign(h.incident, patch);
      expect(await startNetworkIsolation(auth, deviceId, { incidentId: h.incident.id, reason: 'Investigation' }, { requestedByKind: 'user' })).toEqual({ error: 'incident_mismatch' });
    }
  });
  it('queues offline, bounds command delivery by expiry and caps TTL at 720 hours', async () => {
    h.device.status = 'offline';
    expect(await startNetworkIsolation(auth, deviceId, { ...input, ttlHours: 1 }, { requestedByKind: 'user' })).not.toHaveProperty('error');
    expect(h.dispatch.mock.calls[0]![0].offlinePolicy.deliverWithinMs).toBeLessThanOrEqual(3_600_000);
    await expect(startNetworkIsolation(auth, deviceId, { ...input, ttlHours: 721 }, { requestedByKind: 'user' })).rejects.toThrow();
  });
  it('refuses invalid control-plane and unavailable relay configuration', async () => {
    expect(await startNetworkIsolation(auth, deviceId, { ...input, remoteRelay: true }, { requestedByKind: 'user' })).toEqual({ error: 'relay_unavailable' });
    h.device.agentServerUrl = 'bad';
    expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).toEqual({ error: 'invalid_allowlist', allowlistReason: 'server_url_invalid' });
  });
  it.each([
    ['serverUrl', 'https://a.example', 'server_url_invalid'],
    ['serverUrl, TURN_HOST', 'https://a.example', 'server_url_invalid'],
    ['AGENT_BACKUP_SERVER_URL', 'https://a.example', 'backup_url_invalid'],
    ['TURN_PORT', 'https://a.example', 'relay_config_invalid'],
    ['TURN_HOST, TURN_TLS_HOST', 'https://a.example', 'relay_config_invalid'],
    ['policyExtras[2]', 'https://a.example', 'policy_invalid'],
    ['policyExtras', 'https://a.example', 'policy_invalid'],
    ['ECH_DOH_ENDPOINT_URLS', 'https://a.example', 'allowlist_invalid'],
    ['AGENT_BACKUP_SERVER_URL', '', 'server_url_missing'],
  ])('maps allowlist error source %s (server url %j) to %s', (source, serverUrl, reason) => {
    expect(allowlistReasonOf(new IsolationAllowlistError(source, 'x'), serverUrl)).toBe(reason);
  });
  it('says why the allowlist is invalid when no server URL is known', async () => {
    const saved = process.env.AGENT_SERVER_URL;
    delete process.env.AGENT_SERVER_URL;
    try {
      h.device.agentServerUrl = null;
      expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).toEqual({ error: 'invalid_allowlist', allowlistReason: 'server_url_missing' });
    } finally {
      if (saved !== undefined) process.env.AGENT_SERVER_URL = saved;
    }
  });
  it('conceals another organization device', async () => {
    h.device.orgId = 'other';
    expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).toEqual({ error: 'device_not_found' });
  });
  it('shows break-glass codes for the agent generation and audits the view without the code', async () => {
    h.row = episode();
    const result = await getBreakGlassCodes(auth, deviceId, isolationId);
    expect(result).toHaveProperty('generation', 2);
    expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'device.isolation.break_glass_code_view', details: { isolationId, generation: 2 } }));
    expect(JSON.stringify(h.audit.mock.calls)).not.toContain(Buffer.alloc(32, 8).toString('base64'));
  });
  it('does not leak ciphertext in listing and exposes the last agent generation', async () => {
    h.row = episode();
    const result = await listDeviceIsolations(auth, deviceId);
    expect(result).toHaveProperty('episodes.0.lastReportedGeneration', 2);
    expect(result).not.toHaveProperty('episodes.0.breakGlassSecretEnc');
  });
  it('says whether a policy change is still waiting on the agent', async () => {
    h.row = episode({ allowSnapshotRevision: 'c1:new', appliedPolicyRevision: 'c1:old' });
    expect(await listDeviceIsolations(auth, deviceId)).toHaveProperty('episodes.0.policyPending', true);
    h.row = episode({ allowSnapshotRevision: 'c1:new', appliedPolicyRevision: 'c1:new' });
    expect(await listDeviceIsolations(auth, deviceId)).toHaveProperty('episodes.0.policyPending', false);
    h.row = episode({ allowSnapshotRevision: 'c1:new', appliedPolicyRevision: 'c1:old' });
    expect(await extendNetworkIsolation(auth, deviceId, isolationId, 24)).toHaveProperty('episode.policyPending', true);
  });
  it('carries the readiness explanation in start eligibility', async () => {
    h.device.networkIsolationReady = false;
    h.device.networkIsolationUnsupportedReason = 'Firewall backend unavailable';
    expect(await listDeviceIsolations(auth, deviceId)).toHaveProperty('startEligibility.networkIsolationUnsupportedReason', 'Firewall backend unavailable');
  });
  it.each(['missing', 'throwing'])('returns the typed secret fault when sealing is %s', async mode => {
    if (mode === 'throwing') h.seal.mockImplementation(() => { throw new Error('key unavailable'); });
    else h.seal.mockReturnValue(null);
    expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).toEqual({ error: 'isolation_secret_unavailable' });
  });
  it.each(['missing', 'throwing'])('returns the typed secret fault when decrypt is %s', async mode => {
    h.row = episode();
    if (mode === 'throwing') h.decrypt.mockImplementation(() => { throw new Error('key unavailable'); });
    else h.decrypt.mockReturnValue(null);
    expect(await getBreakGlassCodes(auth, deviceId, isolationId)).toEqual({ error: 'isolation_secret_unavailable' });
  });
  it('carries an agent readiness refusal explanation in the response', async () => {
    h.device.networkIsolationReady = false;
    h.device.networkIsolationUnsupportedReason = 'Firewall backend unavailable';
    expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).toEqual({ error: 'agent_not_ready', networkIsolationUnsupportedReason: 'Firewall backend unavailable' });
  });
  it('treats missing stored active secret as unavailable', async () => {
    h.row = episode({ breakGlassSecretEnc: '' });
    expect(await getBreakGlassCodes(auth, deviceId, isolationId)).toEqual({ error: 'isolation_secret_unavailable' });
  });
  it('refuses break-glass codes for a resolved episode', async () => {
    h.row = episode({ state: 'released', desiredState: 'released' });
    expect(await getBreakGlassCodes(auth, deviceId, isolationId)).toEqual({ error: 'isolation_conflict' });
    expect(h.decrypt).not.toHaveBeenCalled();
  });
  it('accepts 720 hours and clamps 72 hour command delivery to the standard TTL', async () => {
    const { deliveryTtlMs } = await import('../commandOfflinePolicy');
    expect(await startNetworkIsolation(auth, deviceId, { ...input, ttlHours: 720 }, { requestedByKind: 'user' })).not.toHaveProperty('error');
    expect(await startNetworkIsolation(auth, deviceId, { ...input, ttlHours: 72 }, { requestedByKind: 'user' })).not.toHaveProperty('error');
    expect(h.dispatch.mock.calls[0]![0].offlinePolicy.deliverWithinMs).toBe(deliveryTtlMs('standard'));
    expect(h.dispatch.mock.calls[1]![0].offlinePolicy.deliverWithinMs).toBeLessThanOrEqual(72 * 3_600_000);
    expect(h.dispatch.mock.calls[1]![0].offlinePolicy.deliverWithinMs).toBeGreaterThan(72 * 3_600_000 - 1000);
  });


  describe('containment policy permits (#10100)', () => {
    const sent = () => h.dispatch.mock.calls[0]![0].payload.parameters;
    // The policy is still read, for its release options only (#10103): what it asked for is recorded
    // when this agent cannot take it.
    it.each([1, 2])('level %i: sends no extras', async (level) => {
      h.device.networkIsolationVersion = level;
      h.resolvePolicy.mockResolvedValue(WITH_EXTRAS);
      expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).not.toHaveProperty('error');
      expect(sent().allow.every((entry: { scope: string }) => entry.scope === 'breeze')).toBe(true);
      expect(sent()).not.toHaveProperty('policyRevision');
      expect(h.row.allowSnapshotRevision).toBeNull();
    });
    it('level 3: appends the policy permits as scope any, without their label', async () => {
      h.device.networkIsolationVersion = 3;
      h.resolvePolicy.mockResolvedValue(WITH_EXTRAS);
      expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).not.toHaveProperty('error');
      expect(h.resolvePolicy).toHaveBeenCalledWith(deviceId);
      expect(sent().allow).toContainEqual({ kind: 'host', host: 'edr.example.test', proto: 'tcp', ports: [443], scope: 'any' });
      expect(h.row.allowSnapshot).toEqual(sent().allow);
      expect(sent().policyRevision).toBe('c1:policy');
      expect(h.row.allowSnapshotRevision).toBe('c1:policy');
    });
    it('level 3 with an empty policy: sends no revision although the resolver has one', async () => {
      h.device.networkIsolationVersion = 3;
      expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).not.toHaveProperty('error');
      expect(h.resolvePolicy).toHaveBeenCalledWith(deviceId);
      expect(sent()).not.toHaveProperty('policyRevision');
    });
    it('audits a refused group that would have supplied a policy', async () => {
      h.device.networkIsolationVersion = 3;
      const refusedGroups = [{ id: 'group-1', refusedFields: ['os_version'] }];
      h.resolvePolicy.mockResolvedValue({ ...NO_EXTRAS, refusedGroups });
      expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).not.toHaveProperty('error');
      expect(h.auditRefused).toHaveBeenCalledWith(orgId, 'device.isolation.policy_group_refused', refusedGroups);
      expect(sent().allow.every((entry: { scope: string }) => entry.scope === 'breeze')).toBe(true);
    });
    it('audits nothing when no group was refused', async () => {
      h.device.networkIsolationVersion = 3;
      h.resolvePolicy.mockResolvedValue(WITH_EXTRAS);
      expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).not.toHaveProperty('error');
      expect(h.auditRefused).not.toHaveBeenCalled();
    });
    it('a malformed stored policy resolves to the fixed permits, with no revision', async () => {
      h.device.networkIsolationVersion = 3;
      h.resolvePolicy.mockResolvedValue({ extraAllow: [], revision: 'c1i:malformed', invalidStoredSettings: true, refusedGroups: [] });
      expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).not.toHaveProperty('error');
      expect(sent().allow.every((entry: { scope: string }) => entry.scope === 'breeze')).toBe(true);
      expect(sent()).not.toHaveProperty('policyRevision');
      expect(h.row.allowSnapshotRevision).toBeNull();
    });
    it('an unreadable policy still isolates, on the fixed permits, and reports the fault', async () => {
      h.device.networkIsolationVersion = 3;
      h.resolvePolicy.mockRejectedValue(new Error('read failed'));
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(await startNetworkIsolation(auth, deviceId, input, { requestedByKind: 'user' })).not.toHaveProperty('error');
        expect(sent().allow.every((entry: { scope: string }) => entry.scope === 'breeze')).toBe(true);
        expect(error).toHaveBeenCalledWith('[isolation] policy unavailable', { deviceId });
        expect(sent()).not.toHaveProperty('policyRevision');
      } finally { error.mockRestore(); }
    });
  });
});
