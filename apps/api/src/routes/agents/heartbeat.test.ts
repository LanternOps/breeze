vi.mock('../../services/networkIsolation/episodeStore', () => ({ findUnresolvedEpisode: vi.fn(async () => null) }));
vi.mock('../../services/networkIsolation/reconcile', () => ({ buildContainmentHeartbeatBlock: vi.fn(async () => ({ networkIsolation: null })), reconcileContainmentReport: vi.fn(async (_tx, _device, _report, _now, context) => { context.row = null; }), noteIsolationReportDropped: vi.fn(), storedContainmentHeartbeatBlock: vi.fn((row) => ({ networkIsolation: row ? { isolationId: row.id, generation: row.generation, desired: row.desiredState, allow: row.allowSnapshot } : null })) }));
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Hono } from 'hono';

// ---------- mocks ----------

const selectMock = vi.fn();
const updateMock = vi.fn();
const insertMock = vi.fn();
const executeMock = vi.fn(async (_query: unknown) => [] as unknown[]);
const runOutsideDbContextMock = vi.fn(async (fn: () => unknown) => fn());
const ingestRollbackObservationMock = vi.hoisted(() => vi.fn());
const recordRestartBitLockerEventsMock = vi.hoisted(() => vi.fn());

// Records the order of key lifecycle events so a test can assert the
// manifest-trust-keyset fetch happens AFTER the org DB context closes
// (the #1105 pool-poison fix). Reset per test.
const callOrder: string[] = [];
// #4673 W02 — org contexts opened by the heartbeat's self-managed wrap.
const orgDbContexts: Array<Record<string, unknown>> = [];

// #5876 — work the heartbeat defers until its DB context exits. Runs inline by
// default; the recovery-marker suite captures it instead so it can assert the
// enqueue happens only after the context is gone.
const afterExit: Array<() => unknown> = [];
const runAfterDbContextExitDefault = (_label: string, work: () => unknown) => { work(); };
const runAfterDbContextExitMock = vi.fn(runAfterDbContextExitDefault);

const recordAgentHealthObservationMock = vi.hoisted(() => vi.fn(async (_input: unknown) => ({
  observationId: 'health-observation-1',
  becameLatest: true,
})));

// Default pass-through behaviour for withSystemDbAccessContext — extracted so
// it can be reinstalled via mockImplementationOnce for calls a test doesn't
// care about, while a specific call (targeted by ordering) is made to reject.
// A `vi.fn()` (rather than a bare async function) is required so a test can
// override ONE of the withSystemDbAccessContext call sites in heartbeat.ts
// (agent-update-policy lookup, topology flags) without touching the others.
// Since #8142 the post-commit policy work runs in the org-scoped
// withDbAccessContext seam below, not here.
const systemDbAccessContextPassthrough = async (fn: () => Promise<unknown>) => {
  callOrder.push('systemCtx:enter');
  const result = await fn();
  callOrder.push('systemCtx:exit');
  return result;
};
const withSystemDbAccessContextMock = vi.fn(systemDbAccessContextPassthrough);
// #8142 — the post-commit policy context is now the SECOND org-scoped context
// of a beat; a vi.fn so a test can fail exactly that call.
const orgDbAccessContextPassthrough = async (ctx: unknown, fn: () => Promise<unknown>) => {
  orgDbContexts.push(ctx as Record<string, unknown>);
  callOrder.push('dbContext:opened');
  const result = await fn();
  callOrder.push('dbContext:released');
  return result;
};
const withDbAccessContextMock = vi.fn(orgDbAccessContextPassthrough);

vi.mock('../../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    execute: (...args: unknown[]) => executeMock(...(args as [unknown])),
  },
  runOutsideDbContext: (...args: unknown[]) =>
    runOutsideDbContextMock(...(args as [any])),
  // #8053 W1a-1 — DeferredCacheFills / HotPathTtlCache consult these. The
  // mock reports a system scope, so unit fills are always cacheable; the
  // org-scoped fill rule (#8142) is proven against real Postgres in
  // agentHotPathQueryBudget.integration.test.ts. No ambient context at flush.
  hasDbAccessContext: () => false,
  getCurrentDbAccessContext: () => ({ scope: 'system' }),
  runAfterDbContextExit: (label: string, work: () => unknown) => runAfterDbContextExitMock(label, work),
  // Pass-through that records when the org-scoped context opens and when its
  // callback resolves — in production the org transaction is released at the
  // latter point.
  // #4673 W02 — also RECORDS the context object. The heartbeat is in
  // SELF_MANAGED_DB_CONTEXT_ACTIONS, so it skips agentAuthMiddleware's
  // request-long wrap and hand-builds this context itself; the only way to
  // prove it copies `currentPartnerId` across from the agent context is to
  // inspect what it passed.
  withDbAccessContext: (...args: unknown[]) => withDbAccessContextMock(...(args as [unknown, () => Promise<unknown>])),
  // Pass-through by default: the effective agent-update-policy lookup (#2123,
  // BEFORE the org block) and the topology flags run in a system context.
  // Invoke the callback so the mocked
  // resolvers still run, and record enter/exit so tests can assert ordering
  // relative to the org context. A `vi.fn()` so an individual test can swap in
  // a rejection for exactly one call site via mockImplementationOnce.
  withSystemDbAccessContext: (...args: unknown[]) =>
    withSystemDbAccessContextMock(...(args as [() => Promise<unknown>])),
  // #8053 / #8142 — SQL-issuing readers in the post-commit policy context run
  // in savepoints; a savepoint is a pass-through here.
  withDbTransaction: async (fn: () => Promise<unknown>) => {
    callOrder.push('savepoint');
    return fn();
  },
}));

vi.mock('../../db/schema', () => ({
  bareMetalRecoveries: {
    id: 'bare_metal_recoveries.id',
    orgId: 'bare_metal_recoveries.org_id',
    deviceId: 'bare_metal_recoveries.device_id',
    snapshotId: 'bare_metal_recoveries.snapshot_id',
    identity: 'bare_metal_recoveries.identity',
    nonceHash: 'bare_metal_recoveries.nonce_hash',
    status: 'bare_metal_recoveries.status',
    rebootedAt: 'bare_metal_recoveries.rebooted_at',
    checkedInAt: 'bare_metal_recoveries.checked_in_at',
    updatedAt: 'bare_metal_recoveries.updated_at',
  },
  devices: {
    id: 'devices.id',
    status: 'devices.status',
    orgId: 'devices.org_id',
    siteId: 'devices.site_id',
    hostname: 'devices.hostname',
    osType: 'devices.os_type',
    osVersion: 'devices.os_version',
    osBuild: 'devices.os_build',
    architecture: 'devices.architecture',
    agentVersion: 'devices.agent_version',
    deviceRole: 'devices.device_role',
    deviceRoleSource: 'devices.device_role_source',
    desktopAccess: 'devices.desktop_access',
    tccPermissions: 'devices.tcc_permissions',
    isHeadless: 'devices.is_headless',
    watchdogStatus: 'devices.watchdog_status',
    watchdogLastSeen: 'devices.watchdog_last_seen',
    watchdogVersion: 'devices.watchdog_version',
    mainAgentSilentSince: 'devices.main_agent_silent_since',
    lastSeenAt: 'devices.last_seen_at',
    agentTokenHash: 'devices.agent_token_hash',
    tokenIssuedAt: 'devices.token_issued_at',
  },
  deviceMetrics: { deviceId: 'device_metrics.device_id' },
  // #3409 PR4c-2 — the real services/commandDelivery runs here, and its
  // secret-delivery claim gate touches these three tables when it withholds
  // an envelope-bearing command.
  deviceCommands: {
    id: 'device_commands.id',
    status: 'device_commands.status',
    payload: 'device_commands.payload',
  },
  scriptExecutions: {
    id: 'script_executions.id',
    deviceId: 'script_executions.device_id',
    status: 'script_executions.status',
    scriptId: 'script_executions.script_id',
  },
  scriptExecutionBatches: {
    id: 'script_execution_batches.id',
    scriptId: 'script_execution_batches.script_id',
    devicesFailed: 'script_execution_batches.devices_failed',
  },
  agentLogs: { deviceId: 'agent_logs.device_id' },
  agentVersions: {
    platform: 'agent_versions.platform',
    architecture: 'agent_versions.architecture',
    component: 'agent_versions.component',
    isLatest: 'agent_versions.is_latest',
    version: 'agent_versions.version',
    createdAt: 'agent_versions.created_at',
  },
  // Resolved via a dynamic import inside PUT /:id/monitoring-results.
  serviceProcessCheckResults: {
    orgId: 'service_process_check_results.org_id',
    deviceId: 'service_process_check_results.device_id',
    details: 'service_process_check_results.details',
  },
}));

// Same route dynamically imports getRedis; null disables the failure-counter
// branch so the test focuses on what is persisted.
vi.mock('../../services/redis', () => ({
  getRedis: vi.fn(() => null),
}));

// Heartbeat schema is large — bypass it by stubbing the validator to make
// the parsed body available via c.req.valid('json') without running real
// zod parsing. The schema's contents aren't what we're testing.
vi.mock('./schemas', () => ({
  heartbeatSchema: {} as any,
}));
vi.mock('@hono/zod-validator', () => ({
  zValidator: () => async (c: any, next: any) => {
    const data = await c.req.json().catch(() => ({}));
    // Patch c.req.valid so the route handler reads through to our raw body.
    const origValid = c.req.valid?.bind(c.req);
    c.req.valid = (_target: string) => data;
    try {
      await next();
    } finally {
      if (origValid) c.req.valid = origValid;
    }
  },
}));

vi.mock('./featureUpdateConfig', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./featureUpdateConfig')>();
  return {
    ...actual,
    // Default block, mirroring buildPatchSourceConfigUpdate's default OFF.
    buildFeatureUpdateConfigUpdate: vi.fn(async () => ({ mode: 'block' as const })),
  };
});

vi.mock('./helpers', () => ({
  maybeQueueThresholdFilesystemAnalysis: vi.fn(),
  buildPolicyProbeConfigUpdate: vi.fn(() => undefined),
  normalizeAgentArchitecture: vi.fn((s: string) => s),
  compareAgentVersions: vi.fn(() => 0),
  buildEventLogConfigUpdate: vi.fn(() => undefined),
  buildHardwareMonitoringConfigUpdate: vi.fn(),
  buildTimeSyncConfigUpdate: vi.fn(),
  buildWorkloadInventoryConfigUpdate: vi.fn(),
  buildMonitoringConfigUpdate: vi.fn(() => undefined),
  buildHelperConfigUpdate: vi.fn(() => undefined),
  // #8053 W1a-1 — the heartbeat reads the Redis entry itself and hands the org
  // loaders in; default to "no cached entry / flag off / PAM fallback off".
  readCachedHelperSettings: vi.fn(async () => null),
  getOrgHelperSettings: vi.fn(async () => ({ enabled: false })),
  resolveOrgPamFallback: vi.fn(async () => ({ uacInterceptionEnabled: false })),
  buildPamConfigUpdate: vi.fn(async () => ({ uacInterceptionEnabled: false })),
  buildPatchSourceConfigUpdate: vi.fn(async () => ({ exclusiveWindowsUpdate: false })),
  // Default OFF, mirroring buildPatchSourceConfigUpdate: every heartbeat test
  // that does not care about warranty still exercises the delivery merge rather
  // than the builder-throws path.
  buildWarrantyConfigUpdate: vi.fn(async () => ({ hpCmslOptedIn: false })),
  buildWakeOnLanConfigUpdate: vi.fn(async () => ({ enabled: false, configureSettings: false as const, firmwareWrites: [] as string[], observeVendors: [] as string[] })),
  // Null = no onedrive policy for the device. Tests that exercise delivery
  // override this per-test. Omitting it entirely would make every heartbeat
  // test silently exercise only the builder-throws path (undefined is not a
  // function) — which is how the delivery merge went untested pre-#2322-review.
  buildOnedriveHelperConfigUpdate: vi.fn(async () => null),
  // #8142 — OneDrive is split: a DB phase inside the policy context, a Graph
  // phase after it commits. Null plan = no onedrive policy for the device.
  loadOnedriveHelperConfigPlan: vi.fn(async () => null),
  finishOnedriveHelperConfig: vi.fn(async () => null),
  // Permissive default (staged + no window = upgrade anytime) and no version
  // pins (issue #2124), so the upgrade gating is transparent to tests that don't
  // care about the org policy. The heartbeat resolves BOTH from this one call.
  getOrgAgentUpdateConfig: vi.fn(async () => ({
    settings: { policy: 'staged', maintenanceWindow: null },
    pins: { agent: null, watchdog: null },
  })),
  // #8053 — the heartbeat reads the cached wrapper. Modelled as an uncached
  // pass-through with the real wrapper's shape (its own system context around
  // getOrgAgentUpdateConfig), so per-test overrides of getOrgAgentUpdateConfig
  // keep working; the cache itself is covered in helpers.agentUpdatePolicy.test.ts.
  getOrgAgentUpdateConfigCached: async (orgId: string) => {
    const helpers = await import('./helpers');
    return withSystemDbAccessContextMock(() => helpers.getOrgAgentUpdateConfig(orgId));
  },
  // Default target mirrors the `selectMock` '0.66.0' convention used across the
  // upgrade tests: the resolver returns the candidate target version, and the
  // gate + compareAgentVersions (default 0 = no newer) decide whether to send it.
  resolvePinnedUpgradeTarget: vi.fn(async () => '0.66.0'),
  // #8053 W1a-1 — the heartbeat's batched read, modelled as the three single
  // calls it replaces (agent, helper, watchdog — the order the blocks ran).
  resolvePinnedUpgradeTargets: async (args: {
    platform: string; architecture: string; agentId?: string;
    requests: Array<{ component: string; pin: string | null }>;
    deviceOs?: unknown; onOsHold?: (hold: unknown) => void;
  }) => {
    const helpers = await import('./helpers');
    const out = new Map<string, string | null>();
    for (const r of args.requests) {
      out.set(r.component, await helpers.resolvePinnedUpgradeTarget({
        component: r.component, platform: args.platform, architecture: args.architecture, pin: r.pin, agentId: args.agentId,
        deviceOs: args.deviceOs, onOsHold: args.onOsHold,
      } as never));
    }
    return out;
  },
  // #4072 — permissive default so the edition gate is transparent to tests
  // that don't exercise it. The edition-gate describe overrides per-test and
  // restores this implementation in afterEach (clearAllMocks does not).
  agentAcceptsServedEdition: vi.fn(() => true),
  // Mirrors the real helper: only a flip INTO 'server' from a different role
  // is withheld from auto-apply; every other transition passes through.
  shouldAutoApplyAgentReportedDeviceRole: vi.fn((current: string | null | undefined, reported: string) =>
    current === reported || (current !== 'server' && reported !== 'server')),
}));

const refreshReadinessMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/bareMetalReadinessRefresh', () => ({
  refreshReadinessAfterRecovery: refreshReadinessMock,
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
}));

// #10190 W05 — restart-decision audit. Its dedupe and freshness rules live in
// services/rebootUserActionAudit.test.ts; here only the wiring is pinned.
const recordRebootUserActionMock = vi.hoisted(() => vi.fn(async () => 'written'));
const noteRebootUserActionDroppedMock = vi.hoisted(() => vi.fn(() => false));
const recordRebootDroppedMock = vi.hoisted(() => vi.fn(async () => 'written'));
vi.mock('../../services/rebootUserActionAudit', () => ({
  recordRebootUserAction: recordRebootUserActionMock,
  recordRebootDropped: recordRebootDroppedMock,
  noteRebootUserActionDropped: noteRebootUserActionDroppedMock,
}));

vi.mock('../../services/deviceIpHistory', () => ({
  processDeviceIPHistoryUpdate: vi.fn(async () => ({ insertedRows: 0 })),
  checkIpHistoryNewRowBudget: vi.fn(async () => true),
  recordIpHistoryNewRows: vi.fn(async () => undefined),
}));

const claimPendingCommandsForDeviceMock = vi.fn(async (): Promise<unknown[]> => []);
const releaseClaimedCommandDeliveryMock = vi.fn(async () => undefined);

// Only claim/release are mocked; the batch decrypt-and-release helper
// (services/commandDelivery, #2414) runs for real so the heartbeat tests below
// exercise the actual release-on-decrypt-failure behavior.
vi.mock('../../services/commandDispatch', () => ({
  claimPendingCommandsForDevice: (...args: unknown[]) =>
    claimPendingCommandsForDeviceMock(...(args as [])),
  releaseClaimedCommandDelivery: (...args: unknown[]) =>
    releaseClaimedCommandDeliveryMock(...(args as [])),
}));

vi.mock('../../services/eventBus', () => ({
  publishEvent: vi.fn(async () => undefined),
}));

vi.mock('../../services/agentRollbackResult', () => ({
  ingestRollbackObservation: ingestRollbackObservationMock,
}));

vi.mock('../../services/restartBitLockerEvents', () => ({
  recordRestartBitLockerEvents: recordRestartBitLockerEventsMock,
}));

const { promotePendingAgentCredentialsMock } = vi.hoisted(() => ({
  promotePendingAgentCredentialsMock: vi.fn(),
}));
vi.mock('../../services/agentTokenPromotion', () => ({
  promotePendingAgentCredentials: promotePendingAgentCredentialsMock,
  PREVIOUS_TOKEN_GRACE_MS: 5 * 60 * 1000,
}));

vi.mock('../../middleware/agentAuth', async () => {
  const { HTTPException } = await import('hono/http-exception');
  return {
    isAgentTokenRotationDue: vi.fn(() => false),
    // #3986 — the ONE definition of the drain claim allowlist. heartbeat.ts reads
    // it as the fail-closed fallback for `agent.claimTypeAllowlist`, so the mock
    // must carry the real value or the fallback would silently mean
    // "unrestricted" in every test.
    DRAIN_CLAIM_TYPE_ALLOWLIST: ['self_uninstall'] as const,
    // #8318 §6.4 — the stale-caller answer: the opaque token_mismatch 401.
    staleAgentCredentialRejection: () => new HTTPException(401, { message: 'Invalid agent credentials' }),
  };
});

// #7970 — the UniFi collector presence probe. A real (registered, so reset per
// test) TTL cache; only the SQL probe is a mock.
const deviceHasAgentCollectorsMock = vi.hoisted(() => vi.fn(async (_db: unknown, _deviceId: string, _orgId: string) => false));
vi.mock('../../services/unifi/unifiCollectorService', async () => {
  const { HotPathTtlCache } = await import('../../services/hotPathCache');
  return {
    agentCollectorAbsenceCache: new HotPathTtlCache<string, boolean>({ name: 'unifi-agent-collector-absence', ttlMs: 300_000, maxEntries: 100 }),
    agentCollectorAbsenceKey: (deviceId: string, orgId: string) => `${orgId}:${deviceId}`,
    deviceHasAgentCollectors: deviceHasAgentCollectorsMock,
  };
});

vi.mock('../../services/agentEditionAutoMigrate', () => ({
  maybeDispatchEditionMigration: vi.fn().mockResolvedValue(undefined),
  // Permissive default so the launch-gating tests below control it explicitly.
  shouldConsiderEditionMigration: vi.fn(() => true),
}));

const { loadTopologyFlagsMock, withResolvedTopologyFlagsMock } = vi.hoisted(() => ({
  loadTopologyFlagsMock: vi.fn(),
  withResolvedTopologyFlagsMock: vi.fn(),
}));
vi.mock('../../services/topology/flags', () => ({
  loadTopologyFlags: (...args: unknown[]) => loadTopologyFlagsMock(...args),
  // #8053 — uncached pass-through with the real wrapper's shape (own system
  // context, org-only scope).
  loadAgentTopologyFlags: (orgId: string) =>
    withSystemDbAccessContextMock(() => loadTopologyFlagsMock({ scope: { orgId } }) as Promise<unknown>),
  withResolvedTopologyFlags: (...args: unknown[]) => withResolvedTopologyFlagsMock(...args),
}));

// #8053 W1a-1 / #8142 — the hierarchy is loaded first in the post-commit policy
// context. By default it is the authenticated device's own (org-1 / partner-1),
// so every builder runs; tests override it to exercise the skip paths.
const TEST_HIERARCHY = vi.hoisted(() => ({
  deviceId: 'device-1', orgId: 'org-1', siteId: 'site-1', deviceRole: 'workstation', osType: 'windows',
  org: { partnerId: 'partner-1', type: 'customer' }, site: null, groupIds: [] as string[],
}));
vi.mock('../../services/deviceHierarchy', () => ({
  loadDeviceHierarchy: vi.fn(async (deviceId: string) => ({ ...TEST_HIERARCHY, deviceId })),
  withHierarchy: (h: unknown) => (h ? { hierarchy: h } : undefined),
}));
vi.mock('../../services/devicePolicySet', () => ({
  loadDevicePolicySet: vi.fn(async () => null),
  withPolicySet: (set: { hierarchy: unknown } | null, h: unknown) =>
    (set ? { hierarchy: set.hierarchy, policySet: set } : h ? { hierarchy: h } : undefined),
}));

vi.mock('../../services/sentry', () => ({
  captureException: vi.fn(),
}));

const recordWorkstationCapabilitiesMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('../../services/callerVerification/workstationCapabilities', () => ({
  recordWorkstationCapabilities: (...args: unknown[]) => recordWorkstationCapabilitiesMock(...args),
}));

vi.mock('../../services/agentHealthObservations', () => ({
  recordAgentHealthObservation: (...args: unknown[]) =>
    recordAgentHealthObservationMock(...(args as [any])),
}));

vi.mock('../../services/remoteAccessPolicy', () => ({
  HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS: 180_000,
  // The resolver's real shape (#8616: `resolved` = an effective config was
  // found). The old stub lacked `settings`, so every beat silently took the
  // resolver's catch path.
  resolveRemoteAccessForDevice: vi.fn(async () => ({
    settings: { vncRelay: false },
    policyName: null,
    policyId: null,
    resolved: true,
  })),
}));

const getActiveTrustKeysetMock = vi.fn();
const getActiveManifestKeyDelegationsMock = vi.fn();

// #8053 — the heartbeat reads the cached variants; the cache itself is covered
// in manifestSigning.test.ts.
vi.mock('../../services/manifestSigning', () => ({
  getActiveTrustKeysetCached: (...args: unknown[]) => {
    callOrder.push('trustKeyset:fetched');
    return getActiveTrustKeysetMock(...(args as []));
  },
  getActiveManifestKeyDelegationsCached: (...args: unknown[]) => {
    callOrder.push('delegations:fetched');
    return getActiveManifestKeyDelegationsMock(...(args as []));
  },
}));

// #8318 wave 1b — the directive builder is unit-tested in
// services/deviceReattach/rebindDirective.test.ts; here only its wiring.
const rebindDirectiveForBeatMock = vi.hoisted(() => vi.fn(async (_input: unknown): Promise<unknown> => undefined));
vi.mock('../../services/deviceReattach/rebindDirective', () => ({
  rebindDirectiveForBeat: (input: unknown) => {
    callOrder.push('rebind:directive');
    return rebindDirectiveForBeatMock(input);
  },
}));

// #8317 — only the signer is replaced; the capability and needs-sync decisions
// run for real (they are unit-tested in agentIdentityAssertion.test.ts).
const signAgentIdentityAssertionMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/agentIdentityAssertion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentIdentityAssertion')>()),
  signAgentIdentityAssertion: (...args: unknown[]) => {
    callOrder.push('identity:signed');
    return signAgentIdentityAssertionMock(...args);
  },
}));

// `routes/metrics` is mocked rather than loaded: heartbeat.ts imports
// `recordAgentHeartbeat` from it directly (as routes/agents/helpers.ts already
// did), and pulling the real module in would drag the whole metrics + db graph
// into this suite. `resolveResponseStatus` keeps its real behaviour, since the
// success/failed split depends on it.
const recordAgentHeartbeatMock = vi.hoisted(() => vi.fn());
vi.mock('../metrics', () => ({
  recordAgentHeartbeat: recordAgentHeartbeatMock,
  resolveResponseStatus: (c: any) => (c?.finalized ? (c.res?.status ?? 500) : 500),
}));

// #4630 — the heartbeat's dynamic-group re-evaluation ENQUEUE site. The
// evaluation itself never runs on the request path any more; the handler only
// hands the device id to the coalescing BullMQ queue.
const requestDeviceGroupReevaluationMock = vi.hoisted(() => vi.fn().mockResolvedValue('job-1'));
const requestStatusTransitionReevaluationMock = vi.hoisted(() => vi.fn());
vi.mock('../../jobs/deviceGroupJobs', () => ({
  requestDeviceGroupReevaluation: requestDeviceGroupReevaluationMock,
  requestStatusTransitionReevaluation: requestStatusTransitionReevaluationMock,
  previousDeviceStatus: vi.fn(() => ({ previousStatusSql: true })),
}));

vi.mock('../../services/reliabilityBaselines', () => ({ createReliabilityBaseline: vi.fn() }));
vi.mock('../../jobs/reliabilityWorker', () => ({ enqueueDeviceReliabilityComputation: vi.fn() }));

const raiseRenamedHostnameCollisionAlertMock = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock('../../services/deviceIdentityCollisionAlert', () => ({
  raiseRenamedHostnameCollisionAlert: raiseRenamedHostnameCollisionAlertMock,
}));

import { and, eq, notInArray, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { heartbeatRoutes, normalizePamUserNotifyProtocolVersion, normalizeRetainStateProtocolVersion, tccPermissionsMeaningfullyChanged } from './heartbeat';
import { devices, bareMetalRecoveries } from '../../db/schema';
import { hashRecoveryNonce } from '../../services/bareMetalRecoveryCodes';
import { createReliabilityBaseline } from '../../services/reliabilityBaselines';
import { enqueueDeviceReliabilityComputation } from '../../jobs/reliabilityWorker';
import { __resetHotPathCachesForTests } from '../../services/hotPathCacheRegistry';

// Otherwise a probe/helper value cached by one test is served to the next for the same org.
beforeEach(() => { __resetHotPathCachesForTests(); });

// Builds a thenable mock-chain so any `.from().where().limit()` access
// resolves to the given value.
// The beat's own-row read is `.limit(1).for('no key update')` (#8318 §6.4,
// selectOwnDeviceRowForUpdate); every other read awaits `.limit()` directly.
function lockableResolved(value: unknown) {
  return Object.assign(Promise.resolve(value), { for: vi.fn(() => Promise.resolve(value)) });
}

function selectChainResolving(value: unknown) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(() => lockableResolved(value)),
        orderBy: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue(value),
        })),
      })),
    })),
  };
}

// A `where(...)` result for the db.update chain that is BOTH awaitable (the
// watchdog-branch update and any caller that ignores the result) AND carries a
// `.returning()` method (the guarded main-branch update reads back whether a
// row actually changed — finding #10 state-transition audit). `returningRows`
// defaults to one row so the guarded write reads as "took effect"; pass `[]` to
// model a terminal-status device whose guarded update matched 0 rows.
function whereResultWithReturning(returningRows: unknown[] = [{ id: 'device-1' }]) {
  const result: Promise<undefined> & { returning?: ReturnType<typeof vi.fn> } =
    Promise.resolve(undefined);
  result.returning = vi.fn().mockResolvedValue(returningRows);
  return result;
}

function buildApp(agentOverrides: Record<string, unknown> = {}): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      installIncarnation: 1,
      deviceId: 'device-1',
      agentId: 'agent-1',
      orgId: 'org-1',
      partnerId: 'partner-1',
      siteId: 'site-1',
      role: 'agent',
      ...agentOverrides,
    });
    await next();
  });
  app.route('/agents', heartbeatRoutes);
  return app;
}

function buildWatchdogApp(): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      installIncarnation: 1,
      deviceId: 'device-1',
      agentId: 'agent-1',
      orgId: 'org-1',
      partnerId: 'partner-1',
      siteId: 'site-1',
      role: 'watchdog',
    });
    await next();
  });
  app.route('/agents', heartbeatRoutes);
  return app;
}

// #2774 — an offboarding tenant's agent authenticates but is narrowed to
// self_uninstall delivery. agentAuthMiddleware sets `tenantDraining`.
function buildDrainingApp(role: 'agent' | 'watchdog' = 'agent'): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      installIncarnation: 1,
      deviceId: 'device-1',
      agentId: 'agent-1',
      orgId: 'org-1',
      partnerId: 'partner-1',
      siteId: 'site-1',
      role,
      tenantDraining: true,
      // #3986 — the real middleware derives this ONCE and every claim site
      // reads it; the harness must mirror that or it would be testing a
      // context shape production never produces.
      claimTypeAllowlist: ['self_uninstall'] as const,
    });
    await next();
  });
  app.route('/agents', heartbeatRoutes);
  return app;
}

// #3986 — a REMOVED device inside the device-remove uninstall drain window.
// Distinct from buildDrainingApp (a healthy device on an OFFBOARDING TENANT):
// this one is the machine itself being uninstalled, and it gets the minimal
// drain beat rather than a full heartbeat.
function buildDeviceDrainApp(opts: { isPreAssignment?: boolean } = {}): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      ...(opts.isPreAssignment ? { isPreAssignment: true } : {}),
      installIncarnation: 1,
      deviceId: 'device-1',
      agentId: 'agent-1',
      orgId: 'org-1',
      partnerId: 'partner-1',
      siteId: 'site-1',
      role: 'agent',
      tenantDraining: false,
      deviceUninstallDraining: true,
      claimTypeAllowlist: ['self_uninstall'] as const,
    });
    await next();
  });
  app.route('/agents', heartbeatRoutes);
  return app;
}

const minimalHeartbeatBody = {
  agentVersion: '0.65.10',
  metrics: {
    cpuPercent: 5,
    ramPercent: 10,
    ramUsedMb: 1024,
    diskPercent: 15,
    diskUsedGb: 30,
  },
};

const healthObservation = {
  schemaVersion: 1,
  deviceId: 'device-1',
  agentVersion: '0.65.10',
  overall: 'warning',
  metricsAvailable: true,
  components: {
    metrics: { state: 'warning', reason: 'disk pressure' },
  },
  observedAt: '2026-08-24T12:00:00.000Z',
};

const originalAgentBackupServerUrl = process.env.AGENT_BACKUP_SERVER_URL;
const originalAgentRequireManifestSigningKeyId = process.env.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID;

afterEach(() => {
  if (originalAgentBackupServerUrl === undefined) {
    delete process.env.AGENT_BACKUP_SERVER_URL;
  } else {
    process.env.AGENT_BACKUP_SERVER_URL = originalAgentBackupServerUrl;
  }
  if (originalAgentRequireManifestSigningKeyId === undefined) {
    delete process.env.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID;
  } else {
    process.env.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID = originalAgentRequireManifestSigningKeyId;
  }
});

describe('POST /agents/:id/heartbeat — reachability ownership', () => {
  const pendingDevice = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date('2026-08-01T00:00:00.000Z'),
    status: 'pending',
    lastSeenAt: null,
    mainAgentSilentSince: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    getActiveManifestKeyDelegationsMock.mockResolvedValue([]);
    orgDbContexts.length = 0;
  });

  it.each([
    { report: undefined, watchdog: false },
    { report: '[invalid', watchdog: false },
    { report: '[]', watchdog: true },
    { report: '[]', watchdog: false },
  ])('backup startup with report $report and watchdog $watchdog', async ({ report, watchdog }) => {
    const startup = await import('../../services/backupStartup');
    const reconcile = startup.reconcileBackupStartup;
    const update = vi.fn(() => { throw new Error('database error'); });
    const check = vi.spyOn(startup, 'reconcileBackupStartup').mockImplementation((_db, agent, value, received) =>
      reconcile({ update }, agent, value, received));
    try {
      const headers = new Headers();
      if (report) headers.set('X-Breeze-Backup-In-Flight', report);
      headers.set('content-type', 'application/json');
      selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
      selectMock.mockReturnValue(selectChainResolving([]));
      updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
      insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
      const app = watchdog ? buildWatchdogApp() : buildApp();
      const response = await app.request('/agents/device-1/heartbeat', {
        method: 'POST', headers,
        body: JSON.stringify(watchdog
          ? { agentVersion: '0.65.10', role: 'watchdog', watchdogState: 'MONITORING' }
          : minimalHeartbeatBody),
      });
      expect(response.status).toBe(200);
      expect(check).toHaveBeenCalledTimes(report && !watchdog ? 1 : 0);
      expect(update).toHaveBeenCalledTimes(report === '[]' && !watchdog ? 1 : 0);
    } finally {
      check.mockRestore();
    }
  });

  // #4673 W02 — the heartbeat is THE agent config-delivery path, and it is in
  // SELF_MANAGED_DB_CONTEXT_ACTIONS: it skips agentAuthMiddleware's
  // request-long wrap and hand-builds its own org context. So it must copy
  // `currentPartnerId` over from the agent context explicitly — nothing
  // inherits it here.
  //
  // Reverting that field to `null` in heartbeat.ts passes every other test in
  // this file (verified by mutation), while silently making Wave 1's
  // partner-wide SELECT branches unmatched for every heartbeat — the exact
  // silent-zero bug this wave fixes. This assertion is the only thing that
  // catches it.
  it('carries currentPartnerId from the agent context onto its self-managed org context (#4673 W02)', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(response.status).toBe(200);
    const orgCtx = orgDbContexts.find((c) => c.scope === 'organization');
    expect(orgCtx).toBeDefined();
    expect(orgCtx!.currentPartnerId).toBe('partner-1');
    // Read-only axis only — the write-capable partner AXIS stays empty.
    expect(orgCtx!.accessiblePartnerIds).toEqual([]);
  });

  // US 2026-09-22 pool deadlock: topology collection used to resolve its flags
  // INSIDE the org transaction, after the IP-history write took the per-org
  // partner-export advisory lock; the partner-axis read then waited on a
  // second pooled connection that never came. The flags must be resolved in a
  // short system context BEFORE the org transaction opens and handed to the
  // topology call, so nothing inside the transaction reaches for the pool.
  it('resolves topology flags in a system context before the org transaction and hands them to topology collection', async () => {
    const flags = { materialization: true, ui: false, physical: false, interfaceHealth: false, diagnostics: false, ai: false };
    loadTopologyFlagsMock.mockImplementation(async () => {
      callOrder.push('topologyFlags:loaded');
      return flags;
    });
    withResolvedTopologyFlagsMock.mockImplementation(async (_resolved: unknown, fn: () => Promise<unknown>) => {
      callOrder.push('topologyFlags:wrapped');
      return fn();
    });
    callOrder.length = 0;
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(response.status).toBe(200);
    expect(loadTopologyFlagsMock).toHaveBeenCalledTimes(1);
    // Flags are a function of the org only (#8053); the site is not passed.
    expect(loadTopologyFlagsMock).toHaveBeenCalledWith({ scope: { orgId: 'org-1' } });
    const loaded = callOrder.indexOf('topologyFlags:loaded');
    const opened = callOrder.indexOf('dbContext:opened');
    expect(loaded).toBeGreaterThan(-1);
    expect(loaded).toBeLessThan(opened);
    expect(callOrder.lastIndexOf('systemCtx:enter', loaded)).toBeGreaterThan(-1);
    expect(callOrder.indexOf('systemCtx:exit', loaded)).toBeLessThan(opened);
    expect(withResolvedTopologyFlagsMock).toHaveBeenCalledWith({ orgId: 'org-1', flags }, expect.any(Function));
  });

  it('checks the daily address-history budget before the org transaction and charges the inserted rows after it', async () => {
    const ipHistory = await import('../../services/deviceIpHistory') as unknown as Record<string, ReturnType<typeof vi.fn>>;
    ipHistory.checkIpHistoryNewRowBudget!.mockImplementation(async () => {
      callOrder.push('ipBudget:checked');
      return false;
    });
    ipHistory.processDeviceIPHistoryUpdate!.mockImplementation(async () => ({ insertedRows: 3 }));
    ipHistory.recordIpHistoryNewRows!.mockImplementation(async () => {
      callOrder.push('ipBudget:recorded');
    });
    callOrder.length = 0;
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        ipHistoryUpdate: {
          currentIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.5', ipType: 'ipv4' }],
          changedIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.5', ipType: 'ipv4' }],
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(ipHistory.processDeviceIPHistoryUpdate).toHaveBeenCalledWith(
      'device-1', 'org-1', expect.any(Object), { newRowsAllowed: false },
    );
    const checked = callOrder.indexOf('ipBudget:checked');
    const opened = callOrder.indexOf('dbContext:opened');
    const released = callOrder.indexOf('dbContext:released');
    const recorded = callOrder.indexOf('ipBudget:recorded');
    expect(checked).toBeGreaterThan(-1);
    expect(checked).toBeLessThan(opened);
    expect(recorded).toBeGreaterThan(released);
    expect(ipHistory.recordIpHistoryNewRows).toHaveBeenCalledWith('device-1', 3);
  });

  it('skips topology collection without a nested flag read when the pre-transaction resolution fails', async () => {
    loadTopologyFlagsMock.mockRejectedValueOnce(new Error('pool busy'));
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(response.status).toBe(200);
    expect(loadTopologyFlagsMock).toHaveBeenCalledTimes(1);
    expect(withResolvedTopologyFlagsMock).not.toHaveBeenCalled();
  });

  it('an authenticated main-agent heartbeat promotes pending to online and advances lastSeenAt', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(response.status).toBe(200);
    const update = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(update.status).toBe('online');
    expect(update.lastSeenAt).toBeInstanceOf(Date);
    // #8318 D-1a: the full beat never carries the parked signal — its
    // absence is how the agent learns it was assigned.
    expect(await response.json()).not.toHaveProperty('parked');
  });

  it('records valid v1 health only after the main heartbeat DB context is released', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    callOrder.length = 0;
    recordAgentHealthObservationMock.mockImplementationOnce(async () => {
      callOrder.push('health:persisted');
      return { observationId: 'health-observation-1', becameLatest: true };
    });

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, healthStatus: healthObservation }),
    });

    expect(response.status).toBe(200);
    expect(recordAgentHealthObservationMock).toHaveBeenCalledWith({
      device: { id: 'device-1', orgId: 'org-1' },
      observation: healthObservation,
      receivedAt: expect.any(Date),
    });
    expect(callOrder.indexOf('dbContext:released')).toBeLessThan(
      callOrder.indexOf('health:persisted'),
    );
  });

  it('does not record a health observation when an old main agent omits it', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(response.status).toBe(200);
    expect(recordAgentHealthObservationMock).not.toHaveBeenCalled();
  });

  describe('caller verification readiness (#6354 W02)', () => {
    function arrange() {
      selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
      selectMock.mockReturnValue(selectChainResolving([]));
      updateMock.mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
      });
      insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
      recordWorkstationCapabilitiesMock.mockClear();
      vi.stubEnv('CALLER_VERIFICATION_ENABLED', 'true');
    }
    afterEach(() => { vi.unstubAllEnvs(); });

    it('touches no readiness store fleet-wide while the feature is dark', async () => {
      arrange();
      vi.stubEnv('CALLER_VERIFICATION_ENABLED', 'false');
      const response = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...minimalHeartbeatBody, helperCapabilities: { callerVerify: true, usernames: ['alex'] } }),
      });
      expect(response.status).toBe(200);
      // recordWorkstationCapabilities is the only Redis write on this path.
      expect(recordWorkstationCapabilitiesMock).not.toHaveBeenCalled();
    });

    it('replaces readiness from the authenticated device after the DB context is released', async () => {
      arrange();
      callOrder.length = 0;
      recordWorkstationCapabilitiesMock.mockImplementationOnce(async () => {
        callOrder.push('readiness:recorded');
      });
      const helperCapabilities = { callerVerify: true, usernames: ['alex'] };
      const response = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...minimalHeartbeatBody, helperCapabilities }),
      });
      expect(response.status).toBe(200);
      expect(recordWorkstationCapabilitiesMock).toHaveBeenCalledWith('org-1', 'device-1', helperCapabilities);
      expect(callOrder.indexOf('dbContext:released')).toBeLessThan(callOrder.indexOf('readiness:recorded'));
    });

    it('clears readiness when an old main agent omits the field', async () => {
      arrange();
      const response = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(minimalHeartbeatBody),
      });
      expect(response.status).toBe(200);
      expect(recordWorkstationCapabilitiesMock).toHaveBeenCalledWith('org-1', 'device-1', undefined);
    });

    // The malformed-report drop is zod-level: schemas.heartbeatTolerance.test.ts.

    it('never lets a watchdog heartbeat touch readiness', async () => {
      arrange();
      const response = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentVersion: '0.65.10', role: 'watchdog', watchdogState: 'MONITORING' }),
      });
      expect(response.status).toBe(200);
      expect(recordWorkstationCapabilitiesMock).not.toHaveBeenCalled();
    });

    // #12321 — only the main agent reports BitLocker restart events.
    it('never records BitLocker restart events from a watchdog heartbeat', async () => {
      arrange();
      const response = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentVersion: '0.65.10', role: 'watchdog', watchdogState: 'MONITORING',
          restartBitLockerEvents: [{ id: 'd'.repeat(32), outcome: 'suspended', atUnixMs: 1 }],
        }),
      });
      expect(response.status).toBe(200);
      expect(recordRestartBitLockerEventsMock).not.toHaveBeenCalled();
      expect(await response.json()).not.toHaveProperty('acknowledgedRestartBitLockerEventIds');
    });
  });

  it('keeps reachability successful and captures a health persistence failure', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    const failure = new Error('health store unavailable');
    recordAgentHealthObservationMock.mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { captureException } = await import('../../services/sentry');

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, healthStatus: healthObservation }),
    });

    expect(response.status).toBe(200);
    expect((setSpy.mock.calls as any[])[0]?.[0]).toMatchObject({ status: 'online' });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed to persist health observation'),
      failure,
    );
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(failure);
    errorSpy.mockRestore();
  });

  it('drops an explicit mismatched health device identity without calling persistence', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { captureException } = await import('../../services/sentry');

    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        healthStatus: { ...healthObservation, deviceId: 'device-2' },
      }),
    });

    expect(response.status).toBe(200);
    expect(recordAgentHealthObservationMock).not.toHaveBeenCalled();
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('identity mismatch') }),
    );
    errorSpy.mockRestore();
  });

  it('an authenticated watchdog heartbeat updates watchdog fields without changing main reachability', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
    selectMock.mockReturnValue(selectChainResolving([]));
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });

    const response = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agentVersion: '0.65.10',
        role: 'watchdog',
        watchdogState: 'MONITORING',
        healthStatus: healthObservation,
      }),
    });

    expect(response.status).toBe(200);
    const update = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(update).toMatchObject({
      watchdogStatus: 'connected',
      watchdogVersion: '0.65.10',
      watchdogLastSeen: expect.any(Date),
    });
    expect(update).not.toHaveProperty('status');
    expect(update).not.toHaveProperty('lastSeenAt');
    expect(recordAgentHealthObservationMock).not.toHaveBeenCalled();
  });

  it('rejects a missing authenticated agent context without a reachability write', async () => {
    const app = new Hono();
    app.route('/agents', heartbeatRoutes);

    const response = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(response.status).toBe(401);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('rejects a watchdog credential declaring the main-agent role without a reachability write', async () => {
    selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));

    const response = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentVersion: '0.65.10', role: 'agent' }),
    });

    expect(response.status).toBe(401);
    expect(updateMock).not.toHaveBeenCalled();
  });

  describe('#8053 W1a-1 hierarchy pass-through', () => {
    const hierarchy = {
      deviceId: 'device-1', orgId: 'org-1', siteId: 'site-1', deviceRole: 'workstation', osType: 'linux',
      org: { partnerId: 'partner-1', type: 'customer' },
      site: { id: 'site-1', name: 'HQ', timezone: 'UTC' },
      groupIds: ['group-1'],
    };

    function arrangeBeat() {
      selectMock.mockReturnValueOnce(selectChainResolving([pendingDevice]));
      selectMock.mockReturnValue(selectChainResolving([]));
      updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
      insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    }

    async function beat() {
      return buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(minimalHeartbeatBody),
      });
    }

    it('loads the hierarchy for the authenticated device and hands it to every resolver', async () => {
      const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
      const helpers = await import('./helpers');
      const { buildFeatureUpdateConfigUpdate } = await import('./featureUpdateConfig');
      vi.mocked(loadDeviceHierarchy).mockResolvedValueOnce(hierarchy as never);
      arrangeBeat();

      expect((await beat()).status).toBe(200);
      expect(loadDeviceHierarchy).toHaveBeenCalledWith('device-1');
      for (const builder of [
        helpers.buildEventLogConfigUpdate, helpers.buildHardwareMonitoringConfigUpdate,
        helpers.buildMonitoringConfigUpdate, helpers.buildPamConfigUpdate,
        helpers.buildPatchSourceConfigUpdate, helpers.buildWarrantyConfigUpdate,
        helpers.buildTimeSyncConfigUpdate, helpers.loadOnedriveHelperConfigPlan,
        helpers.buildWorkloadInventoryConfigUpdate, buildFeatureUpdateConfigUpdate,
      ]) {
        expect(vi.mocked(builder)).toHaveBeenCalledWith('device-1', expect.objectContaining({ hierarchy }));
      }
      // The wake builder also takes the agent's partner, for observe_vendors.
      expect(vi.mocked(helpers.buildWakeOnLanConfigUpdate))
        .toHaveBeenCalledWith('device-1', expect.objectContaining({ hierarchy }), 'partner-1');
      expect(vi.mocked(helpers.buildHelperConfigUpdate))
        .toHaveBeenCalledWith('device-1', 'org-1', expect.objectContaining({ hierarchy }));
      expect(vi.mocked(helpers.buildPolicyProbeConfigUpdate)).toHaveBeenCalledWith('org-1', { partnerId: 'partner-1' });
    });

    it('binds every device-keyed Redis policy cache read to the device org (#8257)', async () => {
      const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
      const helpers = await import('./helpers');
      vi.mocked(loadDeviceHierarchy).mockResolvedValueOnce(hierarchy as never);
      arrangeBeat();

      expect((await beat()).status).toBe(200);
      expect(vi.mocked(helpers.readCachedHelperSettings)).toHaveBeenCalledWith('device-1', 'org-1');
      for (const builder of [
        helpers.buildEventLogConfigUpdate, helpers.buildHardwareMonitoringConfigUpdate,
        helpers.buildMonitoringConfigUpdate, helpers.buildPamConfigUpdate,
      ]) {
        expect(vi.mocked(builder)).toHaveBeenCalledWith('device-1', expect.objectContaining({ hierarchy, orgId: 'org-1' }));
      }
    });

    it('without a hierarchy the cached resolvers name the DEVICE ROW org, not the auth org (#8257)', async () => {
      const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
      const helpers = await import('./helpers');
      vi.mocked(loadDeviceHierarchy).mockRejectedValueOnce(new Error('hierarchy read failed'));
      // The device row (scoped.deviceOrgId) differs from the authenticated agent's org-1.
      selectMock.mockReturnValueOnce(selectChainResolving([{ ...pendingDevice, orgId: 'org-row' }]));
      selectMock.mockReturnValue(selectChainResolving([]));
      updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
      insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

      expect((await beat()).status).toBe(200);
      expect(vi.mocked(helpers.readCachedHelperSettings)).toHaveBeenCalledWith('device-1', 'org-row');
      for (const builder of [
        helpers.buildEventLogConfigUpdate, helpers.buildHardwareMonitoringConfigUpdate,
        helpers.buildMonitoringConfigUpdate, helpers.buildPamConfigUpdate,
      ]) {
        expect(vi.mocked(builder)).toHaveBeenCalledWith('device-1', expect.objectContaining({ orgId: 'org-row' }));
      }
    });

    // Each clause of the identity guard (heartbeat.ts, hierarchy load) must be
    // the SOLE difference in at least one case, so deleting any one turns a
    // test red. `deviceRow` overrides the authenticated device row
    // (scoped.deviceOrgId); `agentOverride` overrides the auth context.
    const missingCases: ReadonlyArray<{
      label: string;
      hierarchy: unknown;
      deviceRow?: Record<string, unknown>;
      agentOverride?: Record<string, unknown>;
      reason: string;
    }> = [
      { label: 'hierarchy not visible at all (null)', hierarchy: null, reason: 'absent' },
      { label: 'hierarchy and agent moved to another org (all org ids differ)', hierarchy: { ...hierarchy, orgId: 'org-2' }, reason: 'org_mismatch' },
      { label: 'only the device row org differs (scoped.deviceOrgId)', hierarchy, deviceRow: { orgId: 'org-9' }, reason: 'org_mismatch' },
      { label: 'only the authenticated agent org differs (agent.orgId)', hierarchy, agentOverride: { orgId: 'org-9' }, reason: 'org_mismatch' },
      { label: 'org re-parented to another partner', hierarchy: { ...hierarchy, org: { partnerId: 'partner-2', type: 'customer' } }, reason: 'partner_mismatch' },
    ];
    for (const c of missingCases) {
      it(`${c.label}: no policy builder runs, nothing is cached, Sentry is told why (#8142)`, async () => {
        const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
        const helpers = await import('./helpers');
        const { buildFeatureUpdateConfigUpdate } = await import('./featureUpdateConfig');
        const { captureException } = await import('../../services/sentry');
        const { orgPolicyProbeCache, orgHelperSettingsCache, orgPamFallbackCache } = await import('../../services/agentOrgSettingsCache');
        vi.mocked(loadDeviceHierarchy).mockResolvedValueOnce(c.hierarchy as never);
        selectMock.mockReturnValueOnce(selectChainResolving([{ ...pendingDevice, ...c.deviceRow }]));
        selectMock.mockReturnValue(selectChainResolving([]));
        updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
        insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

        const res = await buildApp(c.agentOverride).request('/agents/device-1/heartbeat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(minimalHeartbeatBody),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        for (const builder of [
          helpers.buildEventLogConfigUpdate, helpers.buildMonitoringConfigUpdate, helpers.buildPamConfigUpdate,
          helpers.buildPatchSourceConfigUpdate, helpers.buildWarrantyConfigUpdate, helpers.buildTimeSyncConfigUpdate,
          helpers.buildWakeOnLanConfigUpdate, helpers.buildHelperConfigUpdate, helpers.buildPolicyProbeConfigUpdate, helpers.loadOnedriveHelperConfigPlan,
          buildFeatureUpdateConfigUpdate,
        ]) {
          expect(vi.mocked(builder)).not.toHaveBeenCalled();
        }
        // "nothing is cached": every per-org cache stays empty for both orgs involved.
        for (const orgId of ['org-1', 'org-2', 'org-9']) {
          expect(orgPolicyProbeCache.peek(orgId)).toBeUndefined();
          expect(orgHelperSettingsCache.peek(orgId)).toBeUndefined();
          expect(orgPamFallbackCache.peek(orgId)).toBeUndefined();
        }
        expect(body.helperEnabled).toBe(false);
        expect(body.uacInterceptionEnabled).toBe(false);
        expect(vi.mocked(captureException)).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('not visible to its own org') }),
          undefined,
          expect.objectContaining({ reason: c.reason, deviceId: 'device-1' }),
        );
      });
    }

    it('a policy-set load failure keeps the hierarchy: builders get it without a set (#8142)', async () => {
      const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
      const { loadDevicePolicySet } = await import('../../services/devicePolicySet');
      const helpers = await import('./helpers');
      vi.mocked(loadDeviceHierarchy).mockResolvedValueOnce(hierarchy as never);
      vi.mocked(loadDevicePolicySet).mockRejectedValueOnce(new Error('set read failed'));
      arrangeBeat();

      expect((await beat()).status).toBe(200);
      expect(vi.mocked(helpers.buildEventLogConfigUpdate)).toHaveBeenCalledWith('device-1', { hierarchy, orgId: 'org-1' });
      expect(vi.mocked(helpers.buildPolicyProbeConfigUpdate)).toHaveBeenCalledWith('org-1', { partnerId: 'partner-1' });
    });
  });
});

describe('POST /agents/:id/heartbeat — manifestTrustKeys delivery (#639)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getActiveManifestKeyDelegationsMock.mockResolvedValue([]);
    // Module-global watchdog restart-log dedupe cache: without this reset a
    // suite inherits whatever earlier suites logged, so assertions here
    // could pass or fail depending on file execution order.
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();

    // Device lookup → returns a row
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          osVersion: 'Ubuntu 22.04',
          osBuild: null,
          architecture: 'amd64',
          agentVersion: '0.65.10',
          deviceRole: 'server',
          deviceRoleSource: 'auto',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );

    // db.update for devices → no return needed
    updateMock.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => whereResultWithReturning()),
      })),
    });

    // db.insert for deviceMetrics → no return
    insertMock.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });

    // Any further selects (e.g. agentVersions for upgrade lookup) → empty
    selectMock.mockReturnValue(selectChainResolving([]));
  });

  it('includes manifestTrustKeys from getActiveTrustKeyset() in the 200 response', async () => {
    const trustKeys = [
      {
        keyId: 'deploy-2026-05-14-aaaaaaaa',
        publicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        validFrom: '2026-05-14T00:00:00.000Z',
      },
    ];
    getActiveTrustKeysetMock.mockResolvedValue(trustKeys);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.manifestTrustKeys).toEqual(trustKeys);
  });

  it('returns manifestTrustKeys=[] when getActiveTrustKeyset() returns an empty array', async () => {
    getActiveTrustKeysetMock.mockResolvedValue([]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.manifestTrustKeys).toEqual([]);
  });

  it('acknowledges a durably ingested rollback observation after the device update commits', async () => {
    const rollbackObservation = {
      schemaVersion: 1,
      observationId: 'a'.repeat(64),
      rollbackId: '10000000-0000-4000-8000-000000000001',
      deviceId: 'device-1',
      phase: 'restart_requested',
      currentVersion: '2.0.0',
      componentVersions: { agent: '1.9.0' },
      observedAt: '2026-08-25T12:00:00Z',
    };
    ingestRollbackObservationMock.mockResolvedValueOnce({
      acknowledgedObservationId: rollbackObservation.observationId,
    });
    getActiveTrustKeysetMock.mockResolvedValue([]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, rollbackObservation }),
    });

    expect(resp.status).toBe(200);
    expect(ingestRollbackObservationMock).toHaveBeenCalledWith('device-1', rollbackObservation);
    expect(callOrder.indexOf('dbContext:released')).toBeLessThan(callOrder.lastIndexOf('dbContext:opened'));
    await expect(resp.json()).resolves.toMatchObject({
      acknowledgedRollbackObservationId: rollbackObservation.observationId,
    });
  });

  describe('BitLocker restart events (#12321)', () => {
    const bitLockerEvent = (id: string, outcome = 'suspended') => ({
      id: id.repeat(32), operation: 'b'.repeat(32), outcome, atUnixMs: 1796431784663, source: 'reboot',
    });

    it('hands the beat\'s events to the recorder and returns the ids it acknowledges', async () => {
      getActiveTrustKeysetMock.mockResolvedValue([]);
      recordRestartBitLockerEventsMock.mockResolvedValueOnce(['1'.repeat(32)]);
      const events = [bitLockerEvent('1'), bitLockerEvent('2', 'resumed_after_restart')];

      const resp = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...minimalHeartbeatBody, restartBitLockerEvents: events }),
      });

      expect(resp.status).toBe(200);
      expect(recordRestartBitLockerEventsMock).toHaveBeenCalledTimes(1);
      const [access, ctx, raws] = recordRestartBitLockerEventsMock.mock.calls[0]!;
      expect(access).toMatchObject({ scope: 'organization' });
      expect(ctx).toMatchObject({ deviceId: 'device-1', agentId: 'device-1' });
      expect(raws).toEqual(events);
      await expect(resp.json()).resolves.toMatchObject({ acknowledgedRestartBitLockerEventIds: ['1'.repeat(32)] });
    });

    it('omits the acknowledgement when nothing was acknowledged', async () => {
      getActiveTrustKeysetMock.mockResolvedValue([]);
      recordRestartBitLockerEventsMock.mockResolvedValueOnce([]);
      const resp = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...minimalHeartbeatBody, restartBitLockerEvents: [bitLockerEvent('1')] }),
      });
      expect(resp.status).toBe(200);
      expect(await resp.json()).not.toHaveProperty('acknowledgedRestartBitLockerEventIds');
    });

    it('does not call the recorder when no event was sent', async () => {
      getActiveTrustKeysetMock.mockResolvedValue([]);
      const resp = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(minimalHeartbeatBody),
      });
      expect(resp.status).toBe(200);
      expect(recordRestartBitLockerEventsMock).not.toHaveBeenCalled();
      expect(await resp.json()).not.toHaveProperty('acknowledgedRestartBitLockerEventIds');
    });
  });

  it('always includes backup_server_url in configUpdate — value when env set', async () => {
    process.env.AGENT_BACKUP_SERVER_URL = 'https://new.example.com';
    getActiveTrustKeysetMock.mockResolvedValue([]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown>;
    expect(configUpdate.backup_server_url).toBe('https://new.example.com');
  });

  it('always includes backup_server_url in configUpdate — empty string when env unset (clear signal)', async () => {
    delete process.env.AGENT_BACKUP_SERVER_URL;
    getActiveTrustKeysetMock.mockResolvedValue([]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown>;
    expect(configUpdate.backup_server_url).toBe('');
  });

  // Security remediation Wave 6, Task 9 — configUpdate.require_manifest_signing_key_id
  // is ALWAYS sent, as true or false, mirroring AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID.
  // Sending the explicit false is what makes the switch reversible: an agent that
  // already persisted true must revert when the operator reverts the env var, and
  // an omitted key is a no-op on the agent. Agents older than Wave 6 ignore the
  // key whichever way it arrives, so rolling-deploy safety is unaffected.
  it('sends require_manifest_signing_key_id=false in configUpdate when the env var is unset', async () => {
    delete process.env.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID;
    getActiveTrustKeysetMock.mockResolvedValue([]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown>;
    expect(configUpdate.require_manifest_signing_key_id).toBe(false);
  });

  it('sends require_manifest_signing_key_id=false in configUpdate when the env var is explicitly false', async () => {
    process.env.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID = 'false';
    getActiveTrustKeysetMock.mockResolvedValue([]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown>;
    expect(configUpdate.require_manifest_signing_key_id).toBe(false);
  });

  it('sends require_manifest_signing_key_id=true in configUpdate when the env var is true', async () => {
    process.env.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID = 'true';
    getActiveTrustKeysetMock.mockResolvedValue([]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown>;
    expect(configUpdate.require_manifest_signing_key_id).toBe(true);
  });

  it('#1105: fetches the trust keyset AFTER the org DB context is released (not while holding the tx)', async () => {
    getActiveTrustKeysetMock.mockResolvedValue([]);
    callOrder.length = 0;

    await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    // The whole-request transaction must close before getActiveTrustKeyset
    // runs — otherwise the heartbeat holds its org connection while the trust
    // keyset acquires a SECOND pooled connection, which self-deadlocks the
    // pool under a mass agent reconnect (#1105).
    const released = callOrder.indexOf('dbContext:released');
    const fetched = callOrder.indexOf('trustKeyset:fetched');
    expect(released).toBeGreaterThanOrEqual(0);
    expect(fetched).toBeGreaterThanOrEqual(0);
    expect(released).toBeLessThan(fetched);
  });

  it('omits manifestTrustKeys (still 200) when getActiveTrustKeyset throws', async () => {
    getActiveTrustKeysetMock.mockRejectedValue(new Error('boom'));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    // Production behavior: on failure manifestTrustKeys defaults to [] in
    // the REST path so agents don't choke parsing the field. The empty
    // array is also what hosted-SaaS returns when no key is provisioned.
    expect(body.manifestTrustKeys).toEqual([]);
  });
});

// =====================================================================
// Wave 6 Task 7 — signed manifest key delegation delivery.
//
// Heartbeat is the path that actually matters for adoption: enrollment
// happens once, but every agent in the fleet heartbeats, so this is how a
// prepared rotation reaches devices that were already enrolled.
// =====================================================================
describe('POST /agents/:id/heartbeat — signed identity sync (#8317)', () => {
  const DEVICE_ID = '00000000-0000-4000-8000-000000000004';
  const ORG_B = '00000000-0000-4000-8000-0000000000b1';
  const SITE_B = '00000000-0000-4000-8000-0000000000b2';
  const ORG_A = '00000000-0000-4000-8000-0000000000a1';
  const SITE_A = '00000000-0000-4000-8000-0000000000a2';
  const NONCE = '0123456789abcdef0123456789abcdef';
  const assertion = {
    v: 1,
    agentId: 'device-1',
    deviceId: DEVICE_ID,
    orgId: ORG_B,
    siteId: SITE_B,
    nonce: NONCE,
    issuedAt: '2026-10-09T19:00:00Z',
    expiresAt: '2026-10-09T19:15:00Z',
    keyId: 'deploy-2026-10-09-abcdef01',
    signature: 'sig',
  };
  let deviceRow: Record<string, unknown>;
  const deviceUpdateSets: Array<Record<string, unknown>> = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    callOrder.length = 0;
    getActiveTrustKeysetMock.mockResolvedValue([]);
    getActiveManifestKeyDelegationsMock.mockResolvedValue([]);
    signAgentIdentityAssertionMock.mockResolvedValue(assertion);
    const { resetWatchdogRestartLogCacheForTests, resetIdentitySyncLogStateForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
    resetIdentitySyncLogStateForTests();

    // The row the agent authenticated as now lives in org B / site B.
    deviceRow = {
      id: DEVICE_ID,
      orgId: ORG_B,
      siteId: SITE_B,
      hostname: 'host-1',
      osType: 'linux',
      osVersion: 'Ubuntu 22.04',
      osBuild: null,
      architecture: 'amd64',
      agentVersion: '0.65.10',
      deviceRole: 'server',
      deviceRoleSource: 'auto',
      agentTokenHash: 'hash',
      tokenIssuedAt: new Date(),
      ownershipEpoch: 1,
      agentIdentityEpochAck: null,
    };
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    deviceUpdateSets.length = 0;
    updateMock.mockReturnValue({
      set: vi.fn((values: Record<string, unknown>) => {
        deviceUpdateSets.push(values);
        return { where: vi.fn(() => whereResultWithReturning()) };
      }),
    });
    insertMock.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });
    selectMock.mockReturnValue(selectChainResolving([]));
  });

  async function beat(extra: Record<string, unknown>) {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...extra }),
    });
    expect(resp.status).toBe(200);
    return (await resp.json()) as Record<string, unknown>;
  }

  it('sends a signed assertion of the row identity to a capable agent that still holds the old org/site', async () => {
    const body = await beat({
      securityCapabilities: { identitySyncProtocolVersion: 1 },
      reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_A, siteId: SITE_A, nonce: NONCE },
    });

    expect(signAgentIdentityAssertionMock).toHaveBeenCalledWith({
      agentId: 'device-1',
      deviceId: DEVICE_ID,
      orgId: ORG_B,
      siteId: SITE_B,
      nonce: NONCE,
    });
    expect(body.identityAssertion).toEqual(assertion);
    // Signed only after the org transaction released (#1105).
    expect(callOrder.indexOf('dbContext:released')).toBeLessThan(callOrder.indexOf('identity:signed'));
  });

  it('also syncs a site-only change', async () => {
    const body = await beat({
      securityCapabilities: { identitySyncProtocolVersion: 1 },
      reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_A, nonce: NONCE },
    });
    expect(body.identityAssertion).toEqual(assertion);
  });

  it('sends nothing to an agent that does not declare the capability', async () => {
    const body = await beat({
      reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_A, siteId: SITE_A, nonce: NONCE },
    });
    expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('identityAssertion');
  });

  it('#8318 §6.2: a rebind-capable beat records the capability and carries the directive, built after the org transaction', async () => {
    const directive = {
      intentId: '00000000-0000-4000-8000-0000000000c1',
      nonce: NONCE,
      targetDeviceId: '00000000-0000-4000-8000-0000000000c2',
      targetOrgId: ORG_A,
      targetSiteId: SITE_A,
      expiresAt: '2026-10-09T19:15:00Z',
      keyId: 'deploy-2026-10-09-abcdef01',
      signature: 'sig',
    };
    rebindDirectiveForBeatMock.mockResolvedValueOnce(directive);

    const body = await beat({ securityCapabilities: { rebindProtocolVersion: 1 } });

    expect(body.rebind).toEqual(directive);
    expect(rebindDirectiveForBeatMock).toHaveBeenCalledWith({ deviceId: DEVICE_ID, agentId: 'agent-1', rebindProtocolVersion: 1 });
    expect(callOrder.indexOf('dbContext:released')).toBeLessThan(callOrder.indexOf('rebind:directive'));
    expect(deviceUpdateSets.some((set) => set.rebindProtocolVersion === 1)).toBe(true);
  });

  it('#8318 §6.2: a beat without the capability records 0 and carries no directive', async () => {
    const body = await beat({});

    expect(body).not.toHaveProperty('rebind');
    expect(rebindDirectiveForBeatMock).toHaveBeenCalledWith({ deviceId: DEVICE_ID, agentId: 'agent-1', rebindProtocolVersion: 0 });
    expect(deviceUpdateSets.some((set) => set.rebindProtocolVersion === 0)).toBe(true);
  });

  it('sends nothing when the reported identity already matches the row', async () => {
    const body = await beat({
      securityCapabilities: { identitySyncProtocolVersion: 1 },
      reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_B, nonce: NONCE },
    });
    expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('identityAssertion');
  });

  it('never re-points a different device id', async () => {
    const body = await beat({
      securityCapabilities: { identitySyncProtocolVersion: 1 },
      reportedIdentity: { deviceId: '00000000-0000-4000-8000-000000000099', orgId: ORG_A, siteId: SITE_A, nonce: NONCE },
    });
    expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('identityAssertion');
  });

  it('sends nothing, and keeps the beat healthy, when the deployment has no signing key', async () => {
    signAgentIdentityAssertionMock.mockResolvedValueOnce(null);
    const body = await beat({
      securityCapabilities: { identitySyncProtocolVersion: 1 },
      reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_A, siteId: SITE_A, nonce: NONCE },
    });
    expect(signAgentIdentityAssertionMock).toHaveBeenCalledTimes(1);
    expect(body).not.toHaveProperty('identityAssertion');
    expect(body.manifestTrustKeys).toEqual([]);
  });

  it('keeps the heartbeat healthy when signing fails', async () => {
    signAgentIdentityAssertionMock.mockRejectedValueOnce(new Error('no signing key'));
    const body = await beat({
      securityCapabilities: { identitySyncProtocolVersion: 1 },
      reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_A, siteId: SITE_A, nonce: NONCE },
    });
    expect(body).not.toHaveProperty('identityAssertion');
    expect(body.manifestTrustKeys).toEqual([]);
  });

  // PAM ownership epochs W4 (#8206): assertion v2 carries the row's epoch.
  describe('assertion v2 and the identity epoch ack (#8206)', () => {
    const ackWrites = () => deviceUpdateSets.filter((set) => 'agentIdentityEpochAck' in set);

    it('signs v2 with the row epoch for a v2 agent that still holds the old org', async () => {
      deviceRow.ownershipEpoch = 2;
      await beat({
        securityCapabilities: { identitySyncProtocolVersion: 2 },
        reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_A, siteId: SITE_A, nonce: NONCE, ownershipEpoch: 1 },
      });
      expect(signAgentIdentityAssertionMock).toHaveBeenCalledWith({
        agentId: 'device-1',
        deviceId: DEVICE_ID,
        orgId: ORG_B,
        siteId: SITE_B,
        ownershipEpoch: 2,
        nonce: NONCE,
      });
    });

    it('signs nothing for a never-moved device whose v2 agent reports no epoch', async () => {
      const body = await beat({
        securityCapabilities: { identitySyncProtocolVersion: 2 },
        reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_B, nonce: NONCE },
      });
      expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
      expect(body).not.toHaveProperty('identityAssertion');
    });

    it('signs v2 for an epoch-only change (same org and site, older epoch)', async () => {
      deviceRow.ownershipEpoch = 3;
      await beat({
        securityCapabilities: { identitySyncProtocolVersion: 2 },
        reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_B, nonce: NONCE, ownershipEpoch: 2 },
      });
      expect(signAgentIdentityAssertionMock).toHaveBeenCalledWith(expect.objectContaining({ ownershipEpoch: 3, orgId: ORG_B }));
    });

    it('keeps a v1 agent on v1: never signed for an epoch alone, v1 call unchanged after a move', async () => {
      deviceRow.ownershipEpoch = 2;
      await beat({
        securityCapabilities: { identitySyncProtocolVersion: 1 },
        reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_B, nonce: NONCE },
      });
      expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    });

    it('drops a malformed epoch alone and still syncs the identity', async () => {
      const body = await beat({
        securityCapabilities: { identitySyncProtocolVersion: 2 },
        reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_A, siteId: SITE_A, nonce: NONCE, ownershipEpoch: 'two' },
      });
      expect(signAgentIdentityAssertionMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B, ownershipEpoch: 1 }));
      expect(body.identityAssertion).toEqual(assertion);
      expect(ackWrites()).toHaveLength(0);
    });

    it('records the reported epoch as the ack when the agent holds the row org', async () => {
      deviceRow.ownershipEpoch = 2;
      await beat({
        securityCapabilities: { identitySyncProtocolVersion: 2 },
        reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_B, nonce: NONCE, ownershipEpoch: 2 },
      });
      expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
      expect(ackWrites()).toHaveLength(1);
    });

    it('does not write the ack for another org, an epoch above the row, no epoch, or one already acked', async () => {
      deviceRow.ownershipEpoch = 2;
      const cases = [
        { orgId: ORG_A, siteId: SITE_A, ownershipEpoch: 2 },
        { orgId: ORG_B, siteId: SITE_B, ownershipEpoch: 3 },
        { orgId: ORG_B, siteId: SITE_B },
      ];
      for (const reported of cases) {
        deviceUpdateSets.length = 0;
        selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
        await beat({
          securityCapabilities: { identitySyncProtocolVersion: 2 },
          reportedIdentity: { deviceId: DEVICE_ID, nonce: NONCE, ...reported },
        });
        expect(ackWrites()).toHaveLength(0);
      }
      deviceRow.agentIdentityEpochAck = 2;
      deviceUpdateSets.length = 0;
      selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
      await beat({
        securityCapabilities: { identitySyncProtocolVersion: 2 },
        reportedIdentity: { deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_B, nonce: NONCE, ownershipEpoch: 2 },
      });
      expect(ackWrites()).toHaveLength(0);
    });
  });
});

// #8382 — follow-ups from the #8320 review: an agent that refused the
// assertion is not signed one every beat, and a mismatched device id is logged.
describe('POST /agents/:id/heartbeat — identity sync refusals (#8382)', () => {
  const DEVICE_ID = '00000000-0000-4000-8000-000000000004';
  const ORG_B = '00000000-0000-4000-8000-0000000000b1';
  const SITE_B = '00000000-0000-4000-8000-0000000000b2';
  const ORG_A = '00000000-0000-4000-8000-0000000000a1';
  const SITE_A = '00000000-0000-4000-8000-0000000000a2';
  const ORG_C = '00000000-0000-4000-8000-0000000000c1';
  const SITE_C = '00000000-0000-4000-8000-0000000000c2';
  const NONCE = '0123456789abcdef0123456789abcdef';
  const REJECTION_KEY = `identity-sync:rejected:device:${DEVICE_ID}`;
  const capable = { securityCapabilities: { identitySyncProtocolVersion: 1 } };
  const oldIdentity = { deviceId: DEVICE_ID, orgId: ORG_A, siteId: SITE_A, nonce: NONCE };

  // The row the agent authenticated as now lives in org B / site B.
  function queueMovedDeviceRow(id: string = DEVICE_ID) {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id,
          orgId: ORG_B,
          siteId: SITE_B,
          hostname: 'host-1',
          osType: 'linux',
          osVersion: 'Ubuntu 22.04',
          osBuild: null,
          architecture: 'amd64',
          agentVersion: '0.65.10',
          deviceRole: 'server',
          deviceRoleSource: 'auto',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
  }

  function fakeRedis(initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    return {
      store,
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, ...options: unknown[]) => {
        if (options.includes('NX') && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }),
    };
  }

  async function useRedis(redis: ReturnType<typeof fakeRedis> | null) {
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(redis as never);
  }

  let warn: MockInstance<typeof console.warn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    callOrder.length = 0;
    getActiveTrustKeysetMock.mockResolvedValue([]);
    getActiveManifestKeyDelegationsMock.mockResolvedValue([]);
    signAgentIdentityAssertionMock.mockResolvedValue({ v: 1, orgId: ORG_B, siteId: SITE_B, signature: 'sig' });
    const { resetWatchdogRestartLogCacheForTests, resetIdentitySyncLogStateForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
    resetIdentitySyncLogStateForTests();
    const { resetAgentIdentityRejectionLogStateForTests } = await import('../../services/agentIdentityAssertion');
    resetAgentIdentityRejectionLogStateForTests();
    await useRedis(null);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // clearAllMocks keeps queued mockReturnValueOnce rows; one left over by an
    // earlier test would be read as this test's device row.
    selectMock.mockReset();
    queueMovedDeviceRow();
    updateMock.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => whereResultWithReturning()),
      })),
    });
    insertMock.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });
    selectMock.mockReturnValue(selectChainResolving([]));
  });

  afterEach(async () => {
    warn.mockRestore();
    await useRedis(null);
  });

  async function beat(extra: Record<string, unknown>) {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...extra }),
    });
    expect(resp.status).toBe(200);
    return (await resp.json()) as Record<string, unknown>;
  }

  function identityWarnings(fragment: string) {
    return warn.mock.calls.filter((call) => String(call[0]).includes(fragment));
  }

  it('holds the assertion back on a beat that reports the agent refused the current org/site', async () => {
    const redis = fakeRedis();
    await useRedis(redis);
    const body = await beat({
      ...capable,
      reportedIdentity: oldIdentity,
      identityAssertionRejection: { code: 'env_override', orgId: ORG_B, siteId: SITE_B },
    });
    expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('identityAssertion');
    expect(JSON.parse(redis.store.get(REJECTION_KEY) ?? 'null')).toEqual({ code: 'env_override', orgId: ORG_B, siteId: SITE_B });
    const logged = identityWarnings('refused the signed identity assertion');
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[1]).toMatchObject({ agentId: 'device-1', deviceId: DEVICE_ID, orgId: ORG_B, siteId: SITE_B, code: 'env_override' });
  });

  it('keeps holding it back on later beats while the refusal is on record', async () => {
    await useRedis(fakeRedis({ [REJECTION_KEY]: JSON.stringify({ code: 'unpinned_key', orgId: ORG_B, siteId: SITE_B }) }));
    const body = await beat({ ...capable, reportedIdentity: oldIdentity });
    expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('identityAssertion');
  });

  it('signs for a device moved again, whatever the agent refused for the earlier target', async () => {
    await useRedis(fakeRedis({ [REJECTION_KEY]: JSON.stringify({ code: 'gave_up', orgId: ORG_C, siteId: SITE_C }) }));
    const body = await beat({
      ...capable,
      reportedIdentity: oldIdentity,
      identityAssertionRejection: { code: 'gave_up', orgId: ORG_C, siteId: SITE_C },
    });
    expect(signAgentIdentityAssertionMock).toHaveBeenCalledTimes(1);
    expect(body).toHaveProperty('identityAssertion');
  });

  it('signs as before when Redis is unavailable and the beat reports nothing', async () => {
    const body = await beat({ ...capable, reportedIdentity: oldIdentity });
    expect(signAgentIdentityAssertionMock).toHaveBeenCalledTimes(1);
    expect(body).toHaveProperty('identityAssertion');
  });

  it('ignores a refusal from an agent whose identity already matches the row', async () => {
    const redis = fakeRedis();
    await useRedis(redis);
    const body = await beat({
      ...capable,
      reportedIdentity: { ...oldIdentity, orgId: ORG_B, siteId: SITE_B },
      identityAssertionRejection: { code: 'invalid', orgId: ORG_B, siteId: SITE_B },
    });
    expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('identityAssertion');
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('warns, rate-limited, when the reported device id is not the row, and still sends nothing', async () => {
    const otherDevice = '00000000-0000-4000-8000-000000000099';
    const body = await beat({ ...capable, reportedIdentity: { ...oldIdentity, deviceId: otherDevice } });
    expect(signAgentIdentityAssertionMock).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('identityAssertion');
    const mismatch = identityWarnings('device id that is not the device its credential belongs to');
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]?.[1]).toEqual({ agentId: 'device-1', reportedDeviceId: otherDevice, rowDeviceId: DEVICE_ID });

    queueMovedDeviceRow();
    await beat({ ...capable, reportedIdentity: { ...oldIdentity, deviceId: otherDevice } });
    expect(identityWarnings('device id that is not the device its credential belongs to')).toHaveLength(1);
  });

  // #8623 — the limit is per device: a second device with a copied agent.yaml
  // is not hidden behind the first one's warning.
  it('rate-limits the device-id mismatch per device, not fleet-wide', async () => {
    const SECOND_DEVICE_ID = '00000000-0000-4000-8000-000000000005';
    const otherDevice = '00000000-0000-4000-8000-000000000099';
    await beat({ ...capable, reportedIdentity: { ...oldIdentity, deviceId: otherDevice } });
    queueMovedDeviceRow();
    await beat({ ...capable, reportedIdentity: { ...oldIdentity, deviceId: otherDevice } });
    expect(identityWarnings('device id that is not the device its credential belongs to')).toHaveLength(1);

    queueMovedDeviceRow(SECOND_DEVICE_ID);
    await beat({ ...capable, reportedIdentity: { ...oldIdentity, deviceId: otherDevice } });
    const mismatch = identityWarnings('device id that is not the device its credential belongs to');
    expect(mismatch).toHaveLength(2);
    expect(mismatch[1]?.[1]).toEqual({ agentId: 'device-1', reportedDeviceId: otherDevice, rowDeviceId: SECOND_DEVICE_ID });
  });

  it('does not warn about a device id from an agent without the capability', async () => {
    await beat({ reportedIdentity: { ...oldIdentity, deviceId: '00000000-0000-4000-8000-000000000099' } });
    expect(identityWarnings('device id that is not the device its credential belongs to')).toHaveLength(0);
  });
});

describe('POST /agents/:id/heartbeat — manifestKeyDelegations delivery (Wave 6 Task 7)', () => {
  const delegation = {
    schemaVersion: 1 as const,
    oldKeyId: 'deploy-2026-05-09-aaaaaaaa',
    newKeyId: 'deploy-2026-08-06-bbbbbbbb',
    newPublicKeyB64: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=',
    epoch: 7,
    notBefore: '2026-08-06T00:00:00Z',
    notAfter: '2026-09-05T00:00:00Z',
    signatureBase64: 'c2ln',
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    getActiveManifestKeyDelegationsMock.mockResolvedValue([]);
    // See the note in the #639 suite: the watchdog restart-log cache is
    // module-global, so it must be reset or these assertions inherit
    // dedupe state from whichever suites ran first.
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();

    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          osVersion: 'Ubuntu 22.04',
          osBuild: null,
          architecture: 'amd64',
          agentVersion: '0.65.10',
          deviceRole: 'server',
          deviceRoleSource: 'auto',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    updateMock.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => whereResultWithReturning()),
      })),
    });
    insertMock.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });
    selectMock.mockReturnValue(selectChainResolving([]));
  });

  async function heartbeat() {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
  }

  it('includes manifestKeyDelegations from getActiveManifestKeyDelegations()', async () => {
    getActiveManifestKeyDelegationsMock.mockResolvedValue([delegation]);

    const resp = await heartbeat();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.manifestKeyDelegations).toEqual([delegation]);
  });

  it('returns manifestKeyDelegations=[] when nothing is prepared', async () => {
    const resp = await heartbeat();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.manifestKeyDelegations).toEqual([]);
  });

  it('still returns 200 with an empty list when the delegation lookup throws', async () => {
    // A rotation-record failure must not take down heartbeat: commands,
    // upgrades and token rotation all ride on this response.
    getActiveManifestKeyDelegationsMock.mockRejectedValue(new Error('boom'));

    const resp = await heartbeat();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.manifestKeyDelegations).toEqual([]);
  });

  it('#1105: fetches delegations AFTER the org DB context is released', async () => {
    callOrder.length = 0;
    getActiveManifestKeyDelegationsMock.mockResolvedValue([delegation]);

    await heartbeat();

    const released = callOrder.indexOf('dbContext:released');
    const fetched = callOrder.indexOf('delegations:fetched');
    expect(released).toBeGreaterThanOrEqual(0);
    expect(fetched).toBeGreaterThanOrEqual(0);
    // Same rule as the trust keyset: the org transaction must close before
    // this acquires a second pooled connection, or a mass reconnect
    // self-deadlocks the pool.
    expect(released).toBeLessThan(fetched);
  });

  it('preserves detectWatchdogStateCollapse and the restart-log cache reset export', async () => {
    // Wave 6 Task 7 must not regress the #1121 watchdog surface that other
    // suites in this file depend on.
    const mod = await import('./heartbeat');
    expect(typeof mod.detectWatchdogStateCollapse).toBe('function');
    expect(typeof mod.resetWatchdogRestartLogCacheForTests).toBe('function');
    expect(
      mod.detectWatchdogStateCollapse({ watchdogState: 42 }, undefined),
    ).not.toBeNull();
  });
});

// ---------------------------------------------------------------------
// #800 — main-agent-silent asymmetry detector
// ---------------------------------------------------------------------
// (buildWatchdogApp is defined above near buildApp.)

describe('POST /agents/:id/heartbeat — main-agent-silent asymmetry detector (#800)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    runOutsideDbContextMock.mockClear();
    getActiveTrustKeysetMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
  });

  const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
  const oneMinuteAgo = new Date(Date.now() - 60 * 1000);

  it('Watchdog heartbeat when main agent silent >15min → sets mainAgentSilentSince + emits event', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'TST-LAPTOP-01',
          osType: 'windows',
          architecture: 'amd64',
          lastSeenAt: sixteenMinutesAgo,
          mainAgentSilentSince: null, // first-transition path
        },
      ]),
    );

    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });

    selectMock.mockReturnValue(selectChainResolving([])); // agentVersions etc

    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentVersion: '0.65.15', role: 'watchdog', watchdogState: 'MONITORING' }),
    });

    expect(resp.status).toBe(200);

    // Update called with mainAgentSilentSince set to a Date
    expect(setSpy).toHaveBeenCalled();
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.mainAgentSilentSince).toBeInstanceOf(Date);
    expect(updateArg.watchdogStatus).toBe('connected');

    // Event emitted
    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).toHaveBeenCalledWith(
      'device.main_agent_silent',
      'org-1',
      expect.objectContaining({
        deviceId: 'device-1',
        hostname: 'TST-LAPTOP-01',
        silenceDurationSeconds: expect.any(Number),
      }),
      'heartbeat-watchdog-branch',
      expect.objectContaining({ priority: 'high' }),
    );
  });

  it('Watchdog heartbeat when main agent recently heartbeated → does NOT set mainAgentSilentSince + no event', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          hostname: 'TST-LAPTOP-01',
          lastSeenAt: oneMinuteAgo, // healthy
          mainAgentSilentSince: null,
        },
      ]),
    );
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    selectMock.mockReturnValue(selectChainResolving([]));

    await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentVersion: '0.65.15', role: 'watchdog', watchdogState: 'MONITORING' }),
    });

    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.mainAgentSilentSince).toBeUndefined();
    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('Watchdog heartbeat when device already mainAgentSilentSince → does NOT re-emit event (no spam)', async () => {
    // Already-silent state: subsequent watchdog ticks should idempotently
    // update watchdog cols without re-firing the event.
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          hostname: 'host',
          lastSeenAt: sixteenMinutesAgo,
          mainAgentSilentSince: new Date(Date.now() - 10 * 60 * 1000),
        },
      ]),
    );
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    selectMock.mockReturnValue(selectChainResolving([]));

    await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentVersion: '0.65.15', role: 'watchdog', watchdogState: 'MONITORING' }),
    });

    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    // Already-set timestamp must NOT be overwritten on subsequent ticks
    // (the first-set timestamp tracks "how long has this been going").
    expect(updateArg.mainAgentSilentSince).toBeUndefined();
    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('Main-agent heartbeat after silence → clears mainAgentSilentSince to NULL', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host',
          osType: 'windows',
          architecture: 'amd64',
          agentVersion: '0.65.15',
          deviceRoleSource: 'auto',
          mainAgentSilentSince: new Date(Date.now() - 5 * 60 * 1000), // currently in silent state
        },
      ]),
    );
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));

    await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.mainAgentSilentSince).toBeNull();
    expect(updateArg.status).toBe('online');
  });

  it('Main-agent heartbeat with no prior silence → does not touch mainAgentSilentSince', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host',
          osType: 'windows',
          architecture: 'amd64',
          agentVersion: '0.65.15',
          deviceRoleSource: 'auto',
          mainAgentSilentSince: null,
        },
      ]),
    );
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));

    await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.mainAgentSilentSince).toBeUndefined();
  });
});

// ---------------------------------------------------------------------
// #799 — watchdog restart-stats logging (Layer B)
// ---------------------------------------------------------------------

// Shared device fixture for watchdog-role heartbeat tests.
const watchdogDeviceRow = {
  id: 'device-1',
  orgId: 'org-1',
  siteId: 'site-1',
  hostname: 'host-1',
  osType: 'linux',
  osVersion: 'Ubuntu 22.04',
  osBuild: null,
  architecture: 'amd64',
  agentVersion: '0.65.20',
  deviceRole: 'server',
  deviceRoleSource: 'auto',
  agentTokenHash: 'hash',
  tokenIssuedAt: new Date(),
  watchdogVersion: '0.65.20',
  watchdogStatus: 'connected',
  watchdogLastSeen: new Date(),
};

// `agent_heartbeat_total` had a Grafana panel and a `NoAgentHeartbeats` alert rule
// but no producer — the route never touched the counter, so both read a flat zero
// against a live fleet. These tests pin the producer in place.
describe('POST /agents/:id/heartbeat — agent_heartbeat_total producer', () => {
  let observed: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    observed = [];
    recordAgentHeartbeatMock.mockImplementation((status: string) => {
      observed.push(status);
    });

    selectMock.mockReturnValueOnce(selectChainResolving([watchdogDeviceRow]));
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockImplementation(() => ({ values: vi.fn(() => Promise.resolve(undefined)) }));
    selectMock.mockReturnValue(selectChainResolving([]));
  });

  it('counts an accepted heartbeat as success', async () => {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    expect(observed).toEqual(['success']);
  });

  it('counts a rejected heartbeat as failed', async () => {
    // No middleware sets `agent`, so the handler short-circuits with a 401.
    //
    // In production `agentRoutes.use('/:id/*', agentAuthMiddleware)` sits ABOVE
    // this router, so a bad or missing agent token is rejected before reaching
    // the counter — deliberately. `agent_heartbeat_total` answers "are enrolled
    // agents checking in", and counting unauthenticated traffic to a public URL
    // would let anyone on the internet inflate it. `failed` therefore means an
    // authenticated agent whose beat was rejected downstream.
    const app = new Hono();
    app.route('/agents', heartbeatRoutes);

    const resp = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(401);
    expect(observed).toEqual(['failed']);
  });

  it('does not count requests to sibling routes on the same router', async () => {
    const resp = await buildApp().request('/agents/device-1/config');

    expect(resp.status).toBe(200);
    expect(observed).toEqual([]);
  });

  // The middleware is POST-scoped. `use()` would register for every method, and an
  // authenticated GET to this path 404s — which would be counted as a failed
  // heartbeat and drag `NoAgentHeartbeats` toward firing on pure noise.
  it('does not count a non-POST request to the heartbeat path', async () => {
    const resp = await buildApp().request('/agents/device-1/heartbeat');

    expect(resp.status).toBe(404);
    expect(observed).toEqual([]);
  });

  // Pins the docstring claim that the middleware sits OUTSIDE `bodyLimit`, which
  // holds only because the `on('POST', ...)` is registered before the route. An
  // agent that starts sending oversized payloads is exactly what this counter is
  // meant to surface, so the 413 must be counted rather than vanish.
  // (`zValidator` is mocked to a passthrough in this suite, so the schema-rejection
  // half of that claim cannot be exercised here — bodyLimit is the real thing.)
  it('counts an oversized heartbeat rejected by bodyLimit as failed', async () => {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(5 * 1024 * 1024 + 1),
    });

    expect(resp.status).toBe(413);
    expect(observed).toEqual(['failed']);
  });
});

describe('POST /agents/:id/heartbeat — watchdog restart-stats logging (#799)', () => {
  // Track the values passed to the most recent agentLogs insert.
  let capturedInsertTable: unknown;
  let capturedInsertValues: unknown;

  beforeEach(async () => {
    vi.clearAllMocks();

    // The restart-log dedupe cache is module-global; clear it so each test
    // sees first-occurrence behavior.
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();

    // Device lookup → returns a row with watchdog columns.
    selectMock.mockReturnValueOnce(
      selectChainResolving([watchdogDeviceRow]),
    );

    // db.update for devices (watchdog status update) → no return needed.
    updateMock.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => whereResultWithReturning()),
      })),
    });

    // Intercept db.insert to capture what table and values were provided.
    capturedInsertTable = undefined;
    capturedInsertValues = undefined;
    insertMock.mockImplementation((table: unknown) => {
      capturedInsertTable = table;
      return {
        values: vi.fn((vals: unknown) => {
          capturedInsertValues = vals;
          return Promise.resolve(undefined);
        }),
      };
    });

    // Any further selects (e.g. agentVersions for watchdog upgrade lookup) → empty.
    selectMock.mockReturnValue(selectChainResolving([]));
  });

  it('watchdog heartbeat with mainAgentRestartCount24h=3, flapDetected=false writes a warn-level agent_logs row', async () => {
    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'watchdog',
        agentVersion: '0.65.20',
        watchdogState: 'RECOVERING',
        mainAgentRestartCount24h: 3,
        mainAgentLastRestartAt: '2026-05-22T11:30:00Z',
        flapDetected: false,
      }),
    });

    expect(resp.status).toBe(200);
    // Insert went specifically to agentLogs — assert the table object's sentinel
    // property so a misdirected insert into a different table would be caught.
    expect((capturedInsertTable as { deviceId?: string }).deviceId).toBe('agent_logs.device_id');
    const vals = capturedInsertValues as Record<string, unknown>;
    expect(vals.level).toBe('warn');
    expect(vals.component).toBe('watchdog');
    const fields = vals.fields as Record<string, unknown>;
    expect(fields.count24h).toBe(3);
    expect(fields.flapDetected).toBe(false);
  });

  it('watchdog heartbeat with mainAgentRestartCount24h=5, flapDetected=true writes an error-level agent_logs row', async () => {
    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'watchdog',
        agentVersion: '0.65.20',
        watchdogState: 'FAILOVER',
        mainAgentRestartCount24h: 5,
        mainAgentLastRestartAt: '2026-05-22T10:00:00Z',
        flapDetected: true,
      }),
    });

    expect(resp.status).toBe(200);
    expect((capturedInsertTable as { deviceId?: string }).deviceId).toBe('agent_logs.device_id');
    const vals = capturedInsertValues as Record<string, unknown>;
    expect(vals.level).toBe('error');
    expect(vals.component).toBe('watchdog');
    const fields = vals.fields as Record<string, unknown>;
    expect(fields.count24h).toBe(5);
    expect(fields.flapDetected).toBe(true);
  });

  it('watchdog heartbeat with no restart stats does not write to agent_logs', async () => {
    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'watchdog',
        agentVersion: '0.65.20',
        watchdogState: 'MONITORING',
      }),
    });

    expect(resp.status).toBe(200);
    // insertMock should NOT have been called for agentLogs — no restart activity.
    expect(capturedInsertTable).toBeUndefined();
    expect(capturedInsertValues).toBeUndefined();
  });

  it('suppresses a repeat heartbeat with an identical restart signature (flap-log dedupe)', async () => {
    const body = JSON.stringify({
      role: 'watchdog',
      agentVersion: '0.65.20',
      watchdogState: 'FAILOVER',
      mainAgentRestartCount24h: 5,
      mainAgentLastRestartAt: '2026-05-22T10:00:00Z',
      flapDetected: true,
    });
    const app = buildWatchdogApp();

    const first = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(first.status).toBe(200);
    expect(capturedInsertValues).toBeDefined();

    // Same signature 30s later must not write another row.
    capturedInsertTable = undefined;
    capturedInsertValues = undefined;
    selectMock.mockReturnValueOnce(selectChainResolving([watchdogDeviceRow]));
    const second = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(second.status).toBe(200);
    expect(capturedInsertTable).toBeUndefined();
    expect(capturedInsertValues).toBeUndefined();
  });

  it('a failed insert does not consume the dedupe slot — next heartbeat retries', async () => {
    // First request: the agentLogs insert rejects (transient DB error).
    insertMock.mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.reject(new Error('db down'))),
    }));
    const body = JSON.stringify({
      role: 'watchdog',
      agentVersion: '0.65.20',
      watchdogState: 'FAILOVER',
      mainAgentRestartCount24h: 5,
      mainAgentLastRestartAt: '2026-05-22T10:00:00Z',
      flapDetected: true,
    });
    const app = buildWatchdogApp();
    const first = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(first.status).toBe(200); // insert failure is swallowed
    expect(capturedInsertValues).toBeUndefined();

    // Identical signature 30s later must be retried and land.
    selectMock.mockReturnValueOnce(selectChainResolving([watchdogDeviceRow]));
    const second = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(second.status).toBe(200);
    expect(capturedInsertValues).toBeDefined();
    expect((capturedInsertValues as Record<string, unknown>).level).toBe('error');
  });

  it('writes again when the restart signature changes', async () => {
    const app = buildWatchdogApp();
    const first = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'watchdog',
        agentVersion: '0.65.20',
        watchdogState: 'RECOVERING',
        mainAgentRestartCount24h: 3,
        mainAgentLastRestartAt: '2026-05-22T10:00:00Z',
        flapDetected: false,
      }),
    });
    expect(first.status).toBe(200);
    expect(capturedInsertValues).toBeDefined();

    capturedInsertTable = undefined;
    capturedInsertValues = undefined;
    selectMock.mockReturnValueOnce(selectChainResolving([watchdogDeviceRow]));
    const second = await app.request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'watchdog',
        agentVersion: '0.65.20',
        watchdogState: 'RECOVERING',
        mainAgentRestartCount24h: 4,
        mainAgentLastRestartAt: '2026-05-22T11:00:00Z',
        flapDetected: false,
      }),
    });
    expect(second.status).toBe(200);
    const vals = capturedInsertValues as Record<string, unknown>;
    expect(vals).toBeDefined();
    expect((vals.fields as Record<string, unknown>).count24h).toBe(4);
  });
});

describe('shouldLogWatchdogRestartActivity (flap-log dedupe unit)', () => {
  beforeEach(async () => {
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
  });

  it('logs first occurrence, suppresses identical signature within the hour, re-logs after', async () => {
    const {
      shouldLogWatchdogRestartActivity: shouldLog,
      markWatchdogRestartActivityLogged: mark,
    } = await import('./heartbeat');
    const t0 = 1_000_000;
    expect(shouldLog('dev-a', '5|true|x', t0)).toBe(true);
    mark('dev-a', '5|true|x', t0);
    expect(shouldLog('dev-a', '5|true|x', t0 + 30_000)).toBe(false);
    expect(shouldLog('dev-a', '5|true|x', t0 + 59 * 60_000)).toBe(false);
    // Hourly keep-alive: same signature past the interval logs again.
    expect(shouldLog('dev-a', '5|true|x', t0 + 61 * 60_000)).toBe(true);
  });

  it('an unmarked check does not suppress — a failed insert stays retryable', async () => {
    const { shouldLogWatchdogRestartActivity: shouldLog } = await import('./heartbeat');
    const t0 = 1_000_000;
    expect(shouldLog('dev-a', '5|true|x', t0)).toBe(true);
    // No mark (insert failed) → the next heartbeat retries.
    expect(shouldLog('dev-a', '5|true|x', t0 + 30_000)).toBe(true);
  });

  it('a changed signature logs immediately and devices are independent', async () => {
    const {
      shouldLogWatchdogRestartActivity: shouldLog,
      markWatchdogRestartActivityLogged: mark,
    } = await import('./heartbeat');
    const t0 = 1_000_000;
    expect(shouldLog('dev-a', '3|false|x', t0)).toBe(true);
    mark('dev-a', '3|false|x', t0);
    expect(shouldLog('dev-a', '4|false|y', t0 + 1_000)).toBe(true);
    mark('dev-a', '4|false|y', t0 + 1_000);
    // Different device with the same signature is not deduped against dev-a.
    expect(shouldLog('dev-b', '4|false|y', t0 + 2_000)).toBe(true);
    // Suppression re-arms after each write.
    expect(shouldLog('dev-a', '4|false|y', t0 + 3_000)).toBe(false);
  });

  it('bounds the cache: a capacity insert prunes >24h-stale entries', async () => {
    const {
      markWatchdogRestartActivityLogged: mark,
      watchdogRestartLogCacheSizeForTests: cacheSize,
    } = await import('./heartbeat');
    const t0 = 1_000_000;
    for (let i = 0; i < 10_000; i++) mark(`dev-${i}`, 'sig', t0);
    expect(cacheSize()).toBe(10_000);
    mark('dev-new', 'sig', t0 + 25 * 60 * 60_000);
    // Every stale entry pruned; only the new one remains.
    expect(cacheSize()).toBe(1);
  });

  it('bounds the cache when all entries are fresh: evicts oldest-inserted', async () => {
    const {
      shouldLogWatchdogRestartActivity: shouldLog,
      markWatchdogRestartActivityLogged: mark,
      watchdogRestartLogCacheSizeForTests: cacheSize,
    } = await import('./heartbeat');
    const t0 = 1_000_000;
    for (let i = 0; i < 10_000; i++) mark(`dev-${i}`, 'sig', t0);
    mark('dev-new', 'sig', t0 + 60_000);
    expect(cacheSize()).toBe(10_000);
    // dev-0 (oldest-inserted) was evicted → no longer suppressed.
    expect(shouldLog('dev-0', 'sig', t0 + 61_000)).toBe(true);
    expect(shouldLog('dev-new', 'sig', t0 + 61_000)).toBe(false);
  });
});

// #8623 — the device-id mismatch warning is limited per device, in a map that
// stays bounded on a 10k+ agent fleet.
describe('claimIdentityDeviceMismatchWarning (per-device limit unit)', () => {
  const INTERVAL = 10 * 60 * 1000;
  const CAP = 10_000;

  beforeEach(async () => {
    const { resetIdentitySyncLogStateForTests } = await import('./heartbeat');
    resetIdentitySyncLogStateForTests();
  });

  it('limits each device on its own and re-arms after the interval', async () => {
    const { claimIdentityDeviceMismatchWarning: claim } = await import('./heartbeat');
    const t0 = 1_000_000;
    expect(claim('dev-a', t0)).toBe(true);
    // dev-a beating every minute does not use up a fleet-wide limit...
    for (let i = 1; i < 10; i++) expect(claim('dev-a', t0 + i * 60_000)).toBe(false);
    // ...so dev-b is still logged.
    expect(claim('dev-b', t0 + 9 * 60_000)).toBe(true);
    expect(claim('dev-b', t0 + 9 * 60_000 + 1)).toBe(false);
    expect(claim('dev-a', t0 + INTERVAL)).toBe(true);
    // The clock stepped back an hour: the device is not muted until it catches up.
    expect(claim('dev-a', t0 + INTERVAL - 60 * 60_000)).toBe(true);
    expect(claim('dev-a', t0 + INTERVAL - 60 * 60_000 + 60_000)).toBe(false);
  });

  it('bounds the map: a full map drops the entries past the interval', async () => {
    const {
      claimIdentityDeviceMismatchWarning: claim,
      identityDeviceMismatchLogSizeForTests: size,
    } = await import('./heartbeat');
    const t0 = 1_000_000;
    for (let i = 0; i < CAP; i++) claim(`dev-${i}`, t0 + i);
    expect(size()).toBe(CAP);
    // dev-0 … dev-4999 are past the interval by now; the rest are not.
    const now = t0 + INTERVAL + CAP / 2 - 1;
    expect(claim('dev-new', now)).toBe(true);
    expect(size()).toBe(CAP / 2 + 1);
    expect(claim(`dev-${CAP / 2}`, now)).toBe(false);
    expect(claim(`dev-${CAP - 1}`, now)).toBe(false);
  });

  it('bounds the map when every entry is recent: drops the one logged longest ago', async () => {
    const {
      claimIdentityDeviceMismatchWarning: claim,
      identityDeviceMismatchLogSizeForTests: size,
    } = await import('./heartbeat');
    const t0 = 1_000_000;
    for (let i = 0; i < CAP; i++) claim(`dev-${i}`, t0);
    // Logged again after the interval, in reverse: the eviction order follows
    // the latest log, so dev-(CAP-1) is now the one logged longest ago.
    for (let i = CAP - 1; i >= 0; i--) expect(claim(`dev-${i}`, t0 + INTERVAL)).toBe(true);
    expect(claim('dev-new', t0 + INTERVAL + 1)).toBe(true);
    expect(size()).toBe(CAP);
    expect(claim('dev-0', t0 + INTERVAL + 2)).toBe(false);
    expect(claim(`dev-${CAP - 1}`, t0 + INTERVAL + 2)).toBe(true);
    expect(size()).toBe(CAP);
  });
});

// ---------------------------------------------------------------------
// #1104 — watchdog-branch agent recovery: when the watchdog heartbeats
// and the MAIN agent is silent (wedged) AND its recorded version is
// behind latest, the response must carry an agent `upgradeTo` so the
// watchdog's existing failover doUpdateAgent() path can recover it.
// Gated on silence to avoid the watchdog and a healthy main agent both
// updating the same binary.
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — watchdog-branch agent recovery upgradeTo (#1104)', () => {
  const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
  const oneMinuteAgo = new Date(Date.now() - 60 * 1000);

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    runOutsideDbContextMock.mockClear();
    getActiveTrustKeysetMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
  });

  // device lookup (once) then all agentVersions lookups resolve to `latest`.
  function primeSelects(deviceRow: Record<string, unknown>, latest: unknown[]) {
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving(latest));
  }

  async function post() {
    return buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // agentVersion here is the WATCHDOG's own version — not the agent's.
      body: JSON.stringify({ role: 'watchdog', agentVersion: '0.65.20', watchdogState: 'FAILOVER' }),
    });
  }

  it('main agent silent + recorded agentVersion behind → returns agent upgradeTo', async () => {
    const { compareAgentVersions } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1); // latest > recorded
    primeSelects(
      {
        id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
        architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: '0.65.20',
        lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: null,
      },
      [{ version: '0.66.0' }],
    );

    const resp = await post();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string };
    expect(body.upgradeTo).toBe('0.66.0');
  });

  it('main agent NOT silent (healthy) → no agent upgradeTo even if version behind', async () => {
    const { compareAgentVersions } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    primeSelects(
      {
        id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
        architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: '0.65.20',
        lastSeenAt: oneMinuteAgo, mainAgentSilentSince: null,
      },
      [{ version: '0.66.0' }],
    );

    const resp = await post();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string };
    expect(body.upgradeTo).toBeUndefined();
  });

  it('main agent silent but already on latest → no agent upgradeTo', async () => {
    const { compareAgentVersions } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(0); // up to date
    primeSelects(
      {
        id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
        architecture: 'amd64', agentVersion: '0.66.0', watchdogVersion: '0.65.20',
        lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
      },
      [{ version: '0.66.0' }],
    );

    const resp = await post();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string };
    expect(body.upgradeTo).toBeUndefined();
  });

  it('main agent silent but no recorded agentVersion → no agent upgradeTo', async () => {
    const { compareAgentVersions } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    primeSelects(
      {
        id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
        architecture: 'amd64', agentVersion: null, watchdogVersion: '0.65.20',
        lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
      },
      [{ version: '0.66.0' }],
    );

    const resp = await post();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string };
    expect(body.upgradeTo).toBeUndefined();
  });

  // #2124 — this recovery path is UNGATED by the update policy, so it carries the
  // same `pinsResolved` fail-closed guard as the watchdog bootstrap: if the pin
  // lookup failed we must NOT recover a wedged agent to global latest and thereby
  // defeat a holdback pin on exactly the devices most likely to hit it.
  it('resolver failure (pins unresolved) → withholds agent recovery upgradeTo (fail closed)', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1); // would upgrade if it got that far
    vi.mocked(getOrgAgentUpdateConfig).mockRejectedValueOnce(new Error('db down'));
    primeSelects(
      {
        id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
        architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: '0.65.20',
        lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
      },
      [{ version: '0.66.0' }],
    );

    const resp = await post();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string };
    expect(body.upgradeTo).toBeUndefined();
  });

  // #2124 — the recovery resolve threads the AGENT pin (versionPins.agent), never
  // the watchdog pin. A mis-wiring here would recover the agent to the watchdog's
  // pinned version. Uses component-keyed impl because the watchdog branch resolves
  // first in this same beat; restored at the end so it does not leak.
  it('recovery resolve threads the AGENT pin with this device’s platform/arch (no cross-wiring)', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig, resolvePinnedUpgradeTarget } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValueOnce({
      settings: { policy: 'auto', maintenanceWindow: null },
      pins: { agent: '0.90.0', watchdog: '0.91.0' },
    });
    vi.mocked(resolvePinnedUpgradeTarget).mockImplementation(
      async ({ component }: { component: string }) => (component === 'agent' ? '0.90.0' : '0.91.0'),
    );
    primeSelects(
      {
        id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
        architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: '0.65.20',
        lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
      },
      [{ version: '0.90.0' }],
    );

    const resp = await post();
    expect(resp.status).toBe(200);

    const agentCall = vi.mocked(resolvePinnedUpgradeTarget).mock.calls
      .map((c) => c[0] as any)
      .find((a) => a.component === 'agent');
    expect(agentCall).toMatchObject({ component: 'agent', pin: '0.90.0', platform: 'windows', architecture: 'amd64' });
    expect(agentCall?.pin).not.toBe('0.91.0'); // watchdog pin must not leak in
    const body = await resp.json() as { upgradeTo?: string };
    expect(body.upgradeTo).toBe('0.90.0');

    // Restore the suite's default resolver impl (clearAllMocks does not).
    vi.mocked(resolvePinnedUpgradeTarget).mockResolvedValue('0.66.0');
  });

  // #12169 — both watchdog-branch resolves (the watchdog's own offer and the
  // agent recovery offer) are judged against the Mac's stored OS version, and a
  // held recovery target yields no upgradeTo.
  it('a Mac below the floor gets no recovery upgradeTo, and both resolves carry its OS', async () => {
    const { compareAgentVersions, resolvePinnedUpgradeTarget } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(resolvePinnedUpgradeTarget).mockResolvedValue(null); // the gate held it
    primeSelects(
      {
        id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'macos', osVersion: 'darwin 12.7.6',
        architecture: 'arm64', agentVersion: '0.65.10', watchdogVersion: '0.65.20',
        lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
      },
      [{ version: '0.90.0' }],
    );

    try {
      const resp = await post();
      expect(resp.status).toBe(200);
      expect(((await resp.json()) as { upgradeTo?: string }).upgradeTo).toBeUndefined();
      const calls = vi.mocked(resolvePinnedUpgradeTarget).mock.calls.map((c) => c[0] as any);
      expect(calls.map((a) => a.component).sort()).toEqual(['agent', 'watchdog']);
      for (const a of calls) {
        expect(a.deviceOs).toEqual({ platform: 'macos', reportedOsVersion: null, storedOsVersion: 'darwin 12.7.6' });
      }
    } finally {
      vi.mocked(resolvePinnedUpgradeTarget).mockResolvedValue('0.66.0');
    }
  });
});


// ---------------------------------------------------------------------
// Controlled fleet rollout — heartbeat is UNCHANGED but must remain correct
// under it. The agent-version upgrade query selects WHERE isLatest=true, so a
// merely-registered-but-un-promoted newer version (isLatest=false) is invisible
// to heartbeat and yields NO upgradeTo. Only the explicitly-promoted version
// (isLatest=true) is offered. These tests pin that contract.
// ---------------------------------------------------------------------
describe('POST /agents/:id/heartbeat — controlled fleet rollout (promotion gates upgradeTo)', () => {
  const agentDeviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'windows',
    osVersion: 'Windows 11',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.70.0',
    deviceRole: 'workstation',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    getActiveTrustKeysetMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  });

  // device lookup (once), then the agentVersions upgrade lookups resolve to
  // `promotedRows`. An empty array models "no isLatest=true row" — i.e. the
  // newer version exists in the table but was never promoted.
  function prime(promotedRows: unknown[]) {
    selectMock.mockReturnValueOnce(selectChainResolving([agentDeviceRow]));
    selectMock.mockReturnValue(selectChainResolving(promotedRows));
  }

  async function beat() {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, agentVersion: '0.70.0' }),
    });
  }

  it('offers upgradeTo for the explicitly-promoted (isLatest=true) version', async () => {
    const { compareAgentVersions, resolvePinnedUpgradeTarget } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1); // promoted > reported
    // The resolver returns the promoted version as the candidate target (its
    // isLatest-query behaviour is unit-tested in helpers.agentUpdatePolicy.test).
    vi.mocked(resolvePinnedUpgradeTarget).mockResolvedValueOnce('0.71.0');
    prime([{ version: '0.71.0' }]);

    const resp = await beat();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { upgradeTo?: string | null };
    expect(body.upgradeTo).toBe('0.71.0');
  });

  it('does NOT offer upgradeTo when the newer version is merely registered but un-promoted (no isLatest=true row)', async () => {
    const { compareAgentVersions, resolvePinnedUpgradeTarget } = await import('./helpers');
    // Even if a comparison WOULD say newer, the resolver returns null (no
    // isLatest=true row and no pin), so the handler never reaches a target.
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(resolvePinnedUpgradeTarget).mockResolvedValueOnce(null);
    prime([]);

    const resp = await beat();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { upgradeTo?: string | null };
    expect(body.upgradeTo).toBeFalsy();
  });
});

// ---------------------------------------------------------------------
// #4072 — artifact-edition offer gate. An agent build that would refuse the
// served artifact edition (updater-side check, post-download) must not be
// OFFERED the version at all: the refusal loop retries every ~60s forever
// with the device stuck in 'updating'. These tests pin the wiring — every
// offer path consults agentAcceptsServedEdition with THIS beat's payload
// values and withholds on false. The predicate's own logic is unit-tested in
// helpers.agentUpdatePolicy.test.ts.
// ---------------------------------------------------------------------
describe('POST /agents/:id/heartbeat — artifact-edition offer gate (#4072)', () => {
  const agentDeviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'windows',
    osVersion: 'Windows 11',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.105.1',
    deviceRole: 'workstation',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    mainAgentSilentSince: null,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    getActiveTrustKeysetMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    const { agentAcceptsServedEdition, compareAgentVersions } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => true);
    vi.mocked(compareAgentVersions).mockReturnValue(1); // target > reported everywhere
  });

  afterEach(async () => {
    // Restore the permissive default for the rest of the file — clearAllMocks
    // clears calls, not implementations, so a leaked `false` would silently
    // withhold offers in every later upgrade test.
    const { agentAcceptsServedEdition, compareAgentVersions } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => true);
    vi.mocked(compareAgentVersions).mockReturnValue(0);
  });

  function prime(versionRows: unknown[]) {
    selectMock.mockReturnValueOnce(selectChainResolving([agentDeviceRow]));
    selectMock.mockReturnValue(selectChainResolving(versionRows));
  }

  async function beat(extra: Record<string, unknown> = {}) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, agentVersion: '0.105.1', ...extra }),
    });
  }

  type OfferBody = { upgradeTo?: string; helperUpgradeTo?: string; watchdogUpgradeTo?: string };

  it('withholds the agent upgrade offer when the build cannot accept the served edition', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    prime([{ version: '0.66.0' }]);

    const resp = await beat();
    expect(resp.status).toBe(200);
    // Main-branch "no offer" serializes as null (matching the un-promoted
    // rollout contract above), which agents treat the same as absent.
    const body = (await resp.json()) as OfferBody;
    expect(body.upgradeTo).toBeFalsy();
  });

  it('withholds the helper offer — including the ungated bootstrap install (no helperVersion reported)', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    prime([{ version: '0.66.0' }]);

    const resp = await beat(); // no helperVersion → would bootstrap-offer latest
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as OfferBody;
    expect(body.helperUpgradeTo).toBeUndefined();
  });

  it('withholds the watchdog offer — including the ungated bootstrap install', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    prime([{ version: '0.66.0' }]); // watchdogVersion absent on row + beat → bootstrap path

    const resp = await beat();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as OfferBody;
    expect(body.watchdogUpgradeTo).toBeUndefined();
  });

  it('hands the withheld device to the auto edition migration hook (fire-and-forget)', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    const { maybeDispatchEditionMigration } = await import('../../services/agentEditionAutoMigrate');
    prime([{ version: '0.66.0' }]);

    const resp = await beat();
    expect(resp.status).toBe(200);
    expect(vi.mocked(maybeDispatchEditionMigration)).toHaveBeenCalledTimes(1);
    const args = vi.mocked(maybeDispatchEditionMigration).mock.calls[0]![0];
    expect(args.device.id).toBe('device-1');
    expect(args.reportedAgentVersion).toBe('0.105.1');
    expect(args.normalizedArch).toBe('amd64');
    expect(typeof args.updateGateAllows).toBe('boolean');
    expect(typeof args.resolveTarget).toBe('function');
  });

  // #12169 — the migration target is resolved through the gated resolver with
  // the device's OS, so a Mac is never migrated onto a build its OS is below.
  it('the edition-migration target resolve carries the device OS (#12169)', async () => {
    const { agentAcceptsServedEdition, resolvePinnedUpgradeTarget } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    const { maybeDispatchEditionMigration } = await import('../../services/agentEditionAutoMigrate');
    prime([{ version: '0.66.0' }]);

    expect((await beat({ osVersion: 'darwin 12.7.6' })).status).toBe(200);
    const args = vi.mocked(maybeDispatchEditionMigration).mock.calls[0]![0];
    vi.mocked(resolvePinnedUpgradeTarget).mockClear();
    await args.resolveTarget();
    const call = vi.mocked(resolvePinnedUpgradeTarget).mock.calls[0]![0] as any;
    expect(call.component).toBe('agent');
    expect(call.deviceOs).toEqual(
      expect.objectContaining({ platform: args.device.osType, reportedOsVersion: 'darwin 12.7.6' }),
    );
  });

  it('does NOT launch the dispatch when the cheap precheck says no (flag off / non-candidate)', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    const { maybeDispatchEditionMigration, shouldConsiderEditionMigration } = await import(
      '../../services/agentEditionAutoMigrate'
    );
    // Once-only: clearAllMocks clears calls, not implementations, so a
    // persistent false here would leak into every later hook test.
    vi.mocked(shouldConsiderEditionMigration).mockReturnValueOnce(false);
    prime([{ version: '0.66.0' }]);

    const resp = await beat();
    expect(resp.status).toBe(200);
    expect(vi.mocked(maybeDispatchEditionMigration)).not.toHaveBeenCalled();
  });

  it('does NOT invoke the auto edition migration hook when the build accepts the served edition', async () => {
    const { maybeDispatchEditionMigration } = await import('../../services/agentEditionAutoMigrate');
    prime([{ version: '0.66.0' }]);

    const resp = await beat();
    expect(resp.status).toBe(200);
    expect(vi.mocked(maybeDispatchEditionMigration)).not.toHaveBeenCalled();
  });

  it('a rejected auto-migration promise never fails the heartbeat', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    const { maybeDispatchEditionMigration } = await import('../../services/agentEditionAutoMigrate');
    vi.mocked(maybeDispatchEditionMigration).mockRejectedValueOnce(new Error('dispatch exploded'));
    prime([{ version: '0.66.0' }]);

    const resp = await beat();
    expect(resp.status).toBe(200);
  });

  it('offers normally when the build accepts the served edition (gate true)', async () => {
    prime([{ version: '0.66.0' }]);

    const resp = await beat();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as OfferBody;
    expect(body.upgradeTo).toBe('0.66.0');
  });

  it('consults the gate with THIS beat’s payload values (reported edition + version), not stored columns', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    prime([{ version: '0.66.0' }]);

    const resp = await beat({ agentEdition: 'self-host' });
    expect(resp.status).toBe(200);
    expect(vi.mocked(agentAcceptsServedEdition)).toHaveBeenCalledWith({
      reportedEdition: 'self-host',
      agentVersion: '0.105.1',
    });
  });

  it('logs the withhold once per device per process, not per heartbeat', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    const { __resetEditionWithheldWarnCacheForTests } = await import('./heartbeat');
    __resetEditionWithheldWarnCacheForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      prime([{ version: '0.66.0' }]);
      await beat();
      prime([{ version: '0.66.0' }]);
      await beat();
      const withheldWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('#4072'));
      expect(withheldWarns).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('routes the withhold to Sentry once per process (fleet-freeze observability parity with the pin-miss path)', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    const { captureException } = await import('../../services/sentry');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    const { __resetEditionWithheldWarnCacheForTests } = await import('./heartbeat');
    __resetEditionWithheldWarnCacheForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      prime([{ version: '0.66.0' }]);
      await beat();
      prime([{ version: '0.66.0' }]);
      await beat();
      const withheldCaptures = vi
        .mocked(captureException)
        .mock.calls.filter((c) => String((c[0] as Error)?.message ?? c[0]).includes('#4072'));
      expect(withheldCaptures).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('re-arms the per-device warn once the device accepts again (a later regression must re-log)', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
    const { __resetEditionWithheldWarnCacheForTests } = await import('./heartbeat');
    __resetEditionWithheldWarnCacheForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      prime([{ version: '0.66.0' }]);
      await beat(); // withheld → warns
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => true);
      prime([{ version: '0.66.0' }]);
      await beat(); // accepting → clears the dedupe entry
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      prime([{ version: '0.66.0' }]);
      await beat(); // regressed → must warn AGAIN
      const withheldWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('#4072'));
      expect(withheldWarns).toHaveLength(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  describe('persisted withheld state (#6449)', () => {
    function primeWithRow(row: Record<string, unknown>) {
      selectMock.mockReturnValueOnce(selectChainResolving([{ ...agentDeviceRow, ...row }]));
      selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    }
    function captureSet() {
      const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
      updateMock.mockReturnValue({ set: setSpy });
      return setSpy;
    }
    const setCalls = (spy: ReturnType<typeof captureSet>) =>
      spy.mock.calls.map((c) => (c as unknown[])[0] as Record<string, unknown>);

    it('stamps reason + since on the device row when the offer is first withheld', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      const setSpy = captureSet();
      primeWithRow({ updateOfferWithheldReason: null, updateOfferWithheldSince: null });

      expect((await beat()).status).toBe(200);
      const withheld = setCalls(setSpy).find((s) => 'updateOfferWithheldReason' in s);
      expect(withheld?.updateOfferWithheldReason).toBe('edition_unconfirmed');
      expect(withheld?.updateOfferWithheldSince).toBeInstanceOf(Date);
    });

    it('does NOT rewrite the columns while the state is unchanged (no hot-path write amplification)', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      const setSpy = captureSet();
      primeWithRow({
        updateOfferWithheldReason: 'edition_unconfirmed',
        updateOfferWithheldSince: new Date('2026-10-01T00:00:00Z'),
      });

      expect((await beat()).status).toBe(200);
      for (const s of setCalls(setSpy)) {
        expect(s).not.toHaveProperty('updateOfferWithheldReason');
        expect(s).not.toHaveProperty('updateOfferWithheldSince');
      }
    });

    it('clears both columns once the device accepts the served edition again', async () => {
      const setSpy = captureSet(); // gate is permissive (true) by default
      primeWithRow({
        updateOfferWithheldReason: 'edition_unconfirmed',
        updateOfferWithheldSince: new Date('2026-10-01T00:00:00Z'),
      });

      expect((await beat()).status).toBe(200);
      const cleared = setCalls(setSpy).find((s) => 'updateOfferWithheldReason' in s);
      expect(cleared?.updateOfferWithheldReason).toBeNull();
      expect(cleared?.updateOfferWithheldSince).toBeNull();
    });

    it('does not flag a device with no resolvable architecture (no build to offer, gate never applied)', async () => {
      const { agentAcceptsServedEdition, normalizeAgentArchitecture } = await import('./helpers');
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      vi.mocked(normalizeAgentArchitecture).mockImplementation((() => null) as never);
      const setSpy = captureSet();
      try {
        primeWithRow({ updateOfferWithheldReason: null, updateOfferWithheldSince: null });
        expect((await beat()).status).toBe(200);
        for (const s of setCalls(setSpy)) {
          expect(s).not.toHaveProperty('updateOfferWithheldReason');
        }
      } finally {
        vi.mocked(normalizeAgentArchitecture).mockImplementation(((s: string) => s) as never);
      }
    });

    it('feeds the persisted verdict from THIS beat’s payload edition + version', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      captureSet();
      primeWithRow({ updateOfferWithheldReason: null, agentEdition: 'stale-stored' });
      await beat({ agentEdition: 'self-host' });
      const calls = vi.mocked(agentAcceptsServedEdition).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const [arg] of calls) {
        expect(arg).toEqual({ reportedEdition: 'self-host', agentVersion: '0.105.1' });
      }
    });

    // #12169 — the minimum-OS hold shares this column with the edition reason.
    describe('minimum-OS hold (#12169)', () => {
      const macRow = { osType: 'macos', osVersion: 'darwin 12.7.6' };
      type HoldArgs = { component: string; onOsHold?: (hold: unknown) => void; deviceOs?: unknown };

      async function holdAgent(reason = 'os_below_minimum') {
        const { resolvePinnedUpgradeTarget } = await import('./helpers');
        vi.mocked(resolvePinnedUpgradeTarget).mockImplementation((async (args: HoldArgs) => {
          if (args.component !== 'agent') return null;
          args.onOsHold?.({
            component: 'agent',
            blockedVersion: '0.140.0',
            reason,
            requiredOs: '13.0',
            reportedOs: reason === 'os_below_minimum' ? '12.7.6' : null,
          });
          return null;
        }) as never);
      }

      afterEach(async () => {
        const { resolvePinnedUpgradeTarget } = await import('./helpers');
        vi.mocked(resolvePinnedUpgradeTarget).mockImplementation((async () => '0.66.0') as never);
      });

      const withheldWrites = (spy: ReturnType<typeof captureSet>) =>
        setCalls(spy).filter((s) => 'updateOfferWithheldReason' in s);

      it('macOS 12 beat gets no upgradeTo and persists os_below_minimum', async () => {
        await holdAgent();
        const setSpy = captureSet();
        primeWithRow({ ...macRow, updateOfferWithheldReason: null, updateOfferWithheldSince: null });

        const resp = await beat({ osVersion: 'darwin 12.7.6' });
        expect(resp.status).toBe(200);
        expect(((await resp.json()) as { upgradeTo?: string }).upgradeTo).toBeFalsy();
        const writes = withheldWrites(setSpy);
        expect(writes).toHaveLength(1);
        expect(writes[0]!.updateOfferWithheldReason).toBe('os_below_minimum');
        expect(writes[0]!.updateOfferWithheldSince).toBeInstanceOf(Date);
      });

      it('passes the beat OS version and the stored one to the resolver', async () => {
        const { resolvePinnedUpgradeTarget } = await import('./helpers');
        captureSet();
        primeWithRow({ ...macRow, updateOfferWithheldReason: null });

        await beat({ osVersion: 'darwin 13.1' });
        const args = vi.mocked(resolvePinnedUpgradeTarget).mock.calls.map((c) => c[0] as HoldArgs);
        expect(args.length).toBeGreaterThan(0);
        for (const a of args) {
          expect(a.deviceOs).toEqual({ platform: 'macos', reportedOsVersion: 'darwin 13.1', storedOsVersion: 'darwin 12.7.6' });
        }
      });

      it('persists os_version_unknown for an unknown-OS hold', async () => {
        await holdAgent('os_version_unknown');
        const setSpy = captureSet();
        primeWithRow({ ...macRow, osVersion: 'darwin', updateOfferWithheldReason: null });

        await beat();
        expect(withheldWrites(setSpy).map((s) => s.updateOfferWithheldReason)).toEqual(['os_version_unknown']);
      });

      it('edition reason wins over an os hold', async () => {
        const { agentAcceptsServedEdition } = await import('./helpers');
        vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
        await holdAgent();
        const setSpy = captureSet();
        primeWithRow({ ...macRow, updateOfferWithheldReason: 'os_below_minimum' });

        await beat();
        expect(withheldWrites(setSpy).map((s) => s.updateOfferWithheldReason)).toEqual(['edition_unconfirmed']);
      });

      it('edition clear leaves os_below_minimum (the edition writer clears only its own code)', async () => {
        await holdAgent();
        const setSpy = captureSet();
        primeWithRow({
          ...macRow,
          updateOfferWithheldReason: 'os_below_minimum',
          updateOfferWithheldSince: new Date('2026-11-01T00:00:00Z'),
        });

        await beat();
        expect(withheldWrites(setSpy)).toHaveLength(0);
      });

      it('edition clears and an os hold applies in the same beat → os_below_minimum', async () => {
        await holdAgent();
        const setSpy = captureSet();
        primeWithRow({ ...macRow, updateOfferWithheldReason: 'edition_unconfirmed' });

        await beat();
        expect(withheldWrites(setSpy).map((s) => s.updateOfferWithheldReason)).toEqual([null, 'os_below_minimum']);
      });

      it('lookup failure keeps os_below_minimum', async () => {
        const { resolvePinnedUpgradeTarget } = await import('./helpers');
        vi.mocked(resolvePinnedUpgradeTarget).mockImplementation((async () => {
          throw new Error('db down');
        }) as never);
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const setSpy = captureSet();
        primeWithRow({ ...macRow, updateOfferWithheldReason: 'os_below_minimum' });

        try {
          expect((await beat()).status).toBe(200);
          expect(withheldWrites(setSpy)).toHaveLength(0);
        } finally {
          errSpy.mockRestore();
        }
      });

      it('a failed hold write is reported and the beat still succeeds', async () => {
        await holdAgent();
        const { captureException } = await import('../../services/sentry');
        const failure = new Error('write failed');
        const setSpy = vi.fn((values: Record<string, unknown>) => {
          if (values.updateOfferWithheldReason === 'os_below_minimum') throw failure;
          return { where: vi.fn(() => whereResultWithReturning()) };
        });
        updateMock.mockReturnValue({ set: setSpy });
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        primeWithRow({ ...macRow, updateOfferWithheldReason: null });

        try {
          const resp = await beat({ osVersion: 'darwin 12.7.6' });
          expect(resp.status).toBe(200);
          expect(((await resp.json()) as { upgradeTo?: string }).upgradeTo).toBeFalsy();
          expect(setSpy.mock.calls.some((c) => c[0].updateOfferWithheldReason === 'os_below_minimum')).toBe(true);
          expect(vi.mocked(captureException)).toHaveBeenCalledWith(failure);
        } finally {
          errSpy.mockRestore();
        }
      });

      it('os hold clears when the device upgrades its OS', async () => {
        const setSpy = captureSet(); // default resolver: no hold
        primeWithRow({ ...macRow, updateOfferWithheldReason: 'os_below_minimum' });

        await beat({ osVersion: 'darwin 13.1' });
        const writes = withheldWrites(setSpy);
        expect(writes).toHaveLength(1);
        expect(writes[0]!.updateOfferWithheldReason).toBeNull();
        expect(writes[0]!.updateOfferWithheldSince).toBeNull();
      });

      it('steady-state held beat writes nothing', async () => {
        await holdAgent();
        const setSpy = captureSet();
        primeWithRow({
          ...macRow,
          updateOfferWithheldReason: 'os_below_minimum',
          updateOfferWithheldSince: new Date('2026-11-01T00:00:00Z'),
        });

        await beat();
        expect(withheldWrites(setSpy)).toHaveLength(0);
      });

      it('a hold on a build the device already runs is not recorded', async () => {
        const { compareAgentVersions } = await import('./helpers');
        vi.mocked(compareAgentVersions).mockReturnValue(0);
        await holdAgent();
        const setSpy = captureSet();
        primeWithRow({ ...macRow, updateOfferWithheldReason: null });

        await beat();
        expect(withheldWrites(setSpy)).toHaveLength(0);
      });
    });

    // #4073 — the update-attempt record stamped by WS update_status is closed
    // by the first heartbeat reporting the target (or a newer) version.
    describe('update attempt record (#4073)', () => {
      const openRecord = {
        updateAttemptStartedAt: new Date('2026-10-01T00:00:00Z'),
        updateAttemptLastAt: new Date('2026-10-01T01:00:00Z'),
        updateAttemptCount: 60,
      };

      // ./helpers is mocked with compareAgentVersions → 0; this block needs
      // the real ordering to tell "below target" from "reached it".
      beforeEach(async () => {
        const { compareAgentVersions } = await import('./helpers');
        const real = await vi.importActual<typeof import('../../services/agentEditionCompat')>(
          '../../services/agentEditionCompat',
        );
        vi.mocked(compareAgentVersions).mockImplementation(real.compareAgentVersions);
      });
      afterEach(async () => {
        const { compareAgentVersions } = await import('./helpers');
        vi.mocked(compareAgentVersions).mockImplementation(() => 0);
      });

      it('clears the record once the reported version reaches the target', async () => {
        const setSpy = captureSet();
        primeWithRow({ ...openRecord, updateAttemptTargetVersion: '0.105.1' });

        expect((await beat()).status).toBe(200);
        const cleared = setCalls(setSpy).find((s) => 'updateAttemptTargetVersion' in s);
        expect(cleared).toMatchObject({
          updateAttemptTargetVersion: null,
          updateAttemptStartedAt: null,
          updateAttemptLastAt: null,
          updateAttemptCount: null,
        });
      });

      it('clears the record when the device lands on a version past the target', async () => {
        const setSpy = captureSet();
        primeWithRow({ ...openRecord, updateAttemptTargetVersion: '0.105.0' });

        expect((await beat()).status).toBe(200);
        const cleared = setCalls(setSpy).find((s) => 'updateAttemptTargetVersion' in s);
        expect(cleared?.updateAttemptTargetVersion).toBeNull();
      });

      it('keeps the record while the device is still below the target (the stuck case)', async () => {
        const setSpy = captureSet();
        primeWithRow({ ...openRecord, updateAttemptTargetVersion: '0.110.0' });

        expect((await beat()).status).toBe(200);
        for (const s of setCalls(setSpy)) {
          expect(s).not.toHaveProperty('updateAttemptTargetVersion');
          expect(s).not.toHaveProperty('updateAttemptStartedAt');
        }
      });

      it('closes the record when the version cannot be compared (never a false stuck alarm)', async () => {
        const setSpy = captureSet();
        primeWithRow({ ...openRecord, updateAttemptTargetVersion: 'not-a-version' });

        expect((await beat()).status).toBe(200);
        const cleared = setCalls(setSpy).find((s) => 'updateAttemptTargetVersion' in s);
        expect(cleared?.updateAttemptTargetVersion).toBeNull();
      });

      it('writes nothing for a device with no open record', async () => {
        const setSpy = captureSet();
        primeWithRow({ updateAttemptTargetVersion: null });

        expect((await beat()).status).toBe(200);
        for (const s of setCalls(setSpy)) {
          expect(s).not.toHaveProperty('updateAttemptTargetVersion');
        }
      });
    });

    it('writes nothing for a healthy device that was never withheld', async () => {
      const setSpy = captureSet();
      primeWithRow({ updateOfferWithheldReason: null, updateOfferWithheldSince: null });

      expect((await beat()).status).toBe(200);
      for (const s of setCalls(setSpy)) {
        expect(s).not.toHaveProperty('updateOfferWithheldReason');
      }
    });
  });

  describe('persisted Breeze Assist install issue (#6925)', () => {
    function primeWithRow(row: Record<string, unknown>) {
      selectMock.mockReturnValueOnce(selectChainResolving([{ ...agentDeviceRow, ...row }]));
      selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    }
    function captureSet() {
      const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
      updateMock.mockReturnValue({ set: setSpy });
      return setSpy;
    }
    const setCalls = (spy: ReturnType<typeof captureSet>) =>
      spy.mock.calls.map((c) => (c as unknown[])[0] as Record<string, unknown>);

    it('stamps issue + since when the agent first reports it is waiting for a helper offer', async () => {
      const setSpy = captureSet();
      primeWithRow({ helperInstallIssue: null, helperInstallIssueSince: null });

      expect((await beat({ helperInstallIssue: 'awaiting_server_offer' })).status).toBe(200);
      const stamped = setCalls(setSpy).find((s) => 'helperInstallIssue' in s);
      expect(stamped?.helperInstallIssue).toBe('awaiting_server_offer');
      expect(stamped?.helperInstallIssueSince).toBeInstanceOf(Date);
    });

    it('does NOT rewrite the columns while the reported issue is unchanged', async () => {
      const setSpy = captureSet();
      primeWithRow({
        helperInstallIssue: 'awaiting_server_offer',
        helperInstallIssueSince: new Date('2026-10-01T00:00:00Z'),
      });

      expect((await beat({ helperInstallIssue: 'awaiting_server_offer' })).status).toBe(200);
      for (const s of setCalls(setSpy)) {
        expect(s).not.toHaveProperty('helperInstallIssue');
        expect(s).not.toHaveProperty('helperInstallIssueSince');
      }
    });

    it('restarts the episode when the issue changes (offer wait → install abandoned)', async () => {
      const setSpy = captureSet();
      primeWithRow({
        helperInstallIssue: 'awaiting_server_offer',
        helperInstallIssueSince: new Date('2026-10-01T00:00:00Z'),
      });

      await beat({ helperInstallIssue: 'install_abandoned' });
      const changed = setCalls(setSpy).find((s) => 'helperInstallIssue' in s);
      expect(changed?.helperInstallIssue).toBe('install_abandoned');
      expect(changed?.helperInstallIssueSince).toBeInstanceOf(Date);
    });

    it('clears both columns when the agent stops reporting an issue', async () => {
      const setSpy = captureSet();
      primeWithRow({
        helperInstallIssue: 'awaiting_server_offer',
        helperInstallIssueSince: new Date('2026-10-01T00:00:00Z'),
      });

      expect((await beat()).status).toBe(200);
      const cleared = setCalls(setSpy).find((s) => 'helperInstallIssue' in s);
      expect(cleared?.helperInstallIssue).toBeNull();
      expect(cleared?.helperInstallIssueSince).toBeNull();
    });

    it('writes nothing for a healthy device (or an agent too old to report the field)', async () => {
      const setSpy = captureSet();
      primeWithRow({ helperInstallIssue: null, helperInstallIssueSince: null });

      expect((await beat()).status).toBe(200);
      for (const s of setCalls(setSpy)) {
        expect(s).not.toHaveProperty('helperInstallIssue');
      }
    });
  });

  describe('watchdog failover branch', () => {
    const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);

    function primeWatchdog() {
      selectMock.mockReturnValueOnce(
        selectChainResolving([
          {
            id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
            architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: '0.65.20',
            lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
          },
        ]),
      );
      selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    }

    async function watchdogBeat() {
      return buildWatchdogApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          role: 'watchdog', agentVersion: '0.65.20', agentEdition: 'hosted', watchdogState: 'FAILOVER',
        }),
      });
    }

    it('withholds BOTH the watchdog self-update and the agent recovery offer when the watchdog build cannot accept the served edition', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      primeWatchdog();

      const resp = await watchdogBeat();
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as OfferBody;
      expect(body.watchdogUpgradeTo).toBeUndefined();
      expect(body.upgradeTo).toBeUndefined();
    });

    it('consults the gate with the WATCHDOG’s own payload (it is the binary that downloads in failover)', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      primeWatchdog();

      const resp = await watchdogBeat();
      expect(resp.status).toBe(200);
      expect(vi.mocked(agentAcceptsServedEdition)).toHaveBeenCalledWith({
        reportedEdition: 'hosted',
        agentVersion: '0.65.20',
      });
      const body = (await resp.json()) as OfferBody;
      expect(body.watchdogUpgradeTo).toBe('0.66.0');
      expect(body.upgradeTo).toBe('0.66.0');
    });

    it('a SILENT watchdog falls back to the device row’s stored agentEdition — deployed watchdogs predate edition reporting, and withholding recovery from the whole hosted fleet would be the regression', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      selectMock.mockReturnValueOnce(
        selectChainResolving([
          {
            id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
            architecture: 'amd64', agentVersion: '0.107.1', watchdogVersion: '0.107.1',
            agentEdition: 'hosted',
            lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
          },
        ]),
      );
      selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

      // Watchdog beat WITHOUT agentEdition — every watchdog in the field today.
      const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'watchdog', agentVersion: '0.107.1', watchdogState: 'FAILOVER' }),
      });
      expect(resp.status).toBe(200);
      expect(vi.mocked(agentAcceptsServedEdition)).toHaveBeenCalledWith({
        reportedEdition: 'hosted',
        agentVersion: '0.107.1',
      });
    });

    it('a SILENT watchdog beat does not resurrect a stale stored watchdogEdition — this beat supersedes it, so the main-agent fallback decides (#4297)', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      selectMock.mockReturnValueOnce(
        selectChainResolving([
          {
            id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
            architecture: 'amd64', agentVersion: '0.107.1', watchdogVersion: '0.108.0',
            // Reported by an earlier, newer watchdog build; the build beating
            // now (e.g. after a rollback) is silent.
            watchdogEdition: 'hosted',
            agentEdition: 'self-host',
            lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
          },
        ]),
      );
      selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

      const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'watchdog', agentVersion: '0.107.1', watchdogState: 'FAILOVER' }),
      });
      expect(resp.status).toBe(200);
      expect(vi.mocked(agentAcceptsServedEdition)).toHaveBeenCalledWith({
        reportedEdition: 'self-host',
        agentVersion: '0.107.1',
      });
    });

    it('a withheld RECOVERY (main agent silent) logs at error level and captures to Sentry — a device stuck offline must never be silent', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      const { captureException } = await import('../../services/sentry');
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      const { __resetEditionWithheldWarnCacheForTests } = await import('./heartbeat');
      __resetEditionWithheldWarnCacheForTests();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        primeWatchdog();
        await watchdogBeat();
        primeWatchdog();
        await watchdogBeat();
        const recoveryErrors = errorSpy.mock.calls.filter(
          (c) => String(c[0]).includes('#4072') && String(c[0]).toLowerCase().includes('recovery'),
        );
        // Deduped per device per process — once, not per failover beat.
        expect(recoveryErrors).toHaveLength(1);
        const recoveryCaptures = vi
          .mocked(captureException)
          .mock.calls.filter((c) => String((c[0] as Error)?.message ?? c[0]).includes('recovery withheld'));
        expect(recoveryCaptures).toHaveLength(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('a MAIN-agent beat re-arms the recovery error — a second wedge weeks later must alert again', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      const { __resetEditionWithheldWarnCacheForTests } = await import('./heartbeat');
      __resetEditionWithheldWarnCacheForTests();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        primeWatchdog();
        await watchdogBeat(); // wedge #1 → recovery error
        // Main agent comes back and beats (proof of recovery) — clears the entry.
        prime([{ version: '0.66.0' }]);
        await beat();
        primeWatchdog();
        await watchdogBeat(); // wedge #2 → must error AGAIN
        const recoveryErrors = errorSpy.mock.calls.filter(
          (c) => String(c[0]).includes('#4072') && String(c[0]).toLowerCase().includes('recovery'),
        );
        expect(recoveryErrors).toHaveLength(2);
      } finally {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('a silent watchdog whose withhold came from the STORED edition reports that stored value in the log, not "none"', async () => {
      const { agentAcceptsServedEdition } = await import('./helpers');
      vi.mocked(agentAcceptsServedEdition).mockImplementation(() => false);
      const { __resetEditionWithheldWarnCacheForTests } = await import('./heartbeat');
      __resetEditionWithheldWarnCacheForTests();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        selectMock.mockReturnValueOnce(
          selectChainResolving([
            {
              id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
              architecture: 'amd64', agentVersion: '0.107.1', watchdogVersion: '0.107.1',
              agentEdition: 'hosted',
              lastSeenAt: sixteenMinutesAgo, mainAgentSilentSince: new Date(),
            },
          ]),
        );
        selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
        const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'watchdog', agentVersion: '0.107.1', watchdogState: 'FAILOVER' }),
        });
        expect(resp.status).toBe(200);
        const recoveryErrors = errorSpy.mock.calls.filter((c) => String(c[0]).includes('#4072'));
        expect(recoveryErrors.length).toBeGreaterThan(0);
        // The decision used the stored 'hosted' fallback — the log must print
        // the value that decided, not the silent payload.
        expect(String(recoveryErrors[0]?.[0])).toContain('reported edition=hosted');
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});

describe('detectWatchdogStateCollapse (#1121)', () => {
  it('reports a collapse when raw body carried watchdogState but validation dropped it', async () => {
    const { detectWatchdogStateCollapse } = await import('./heartbeat');
    expect(
      detectWatchdogStateCollapse({ agentVersion: '1', watchdogState: 42 }, undefined),
    ).toEqual({ field: 'watchdogState', rawValue: '42' });
    expect(
      detectWatchdogStateCollapse({ watchdogState: { nested: true } }, undefined),
    ).toEqual({ field: 'watchdogState', rawValue: '{"nested":true}' });
  });

  it('truncates oversized raw values to 100 chars', async () => {
    const { detectWatchdogStateCollapse } = await import('./heartbeat');
    const big = 'x'.repeat(5000);
    // An oversized STRING would actually pass z.string(); simulate a
    // corrupted huge non-string payload via an array of strings.
    const res = detectWatchdogStateCollapse({ watchdogState: [big] }, undefined);
    expect(res).not.toBeNull();
    expect(res!.rawValue!.length).toBeLessThanOrEqual(100);
  });

  it('returns null when validation kept a value (no collapse)', async () => {
    const { detectWatchdogStateCollapse } = await import('./heartbeat');
    expect(
      detectWatchdogStateCollapse({ watchdogState: 'FAILOVER' }, 'FAILOVER'),
    ).toBeNull();
  });

  it('returns null when the raw body never had the key (normal main-agent heartbeat)', async () => {
    const { detectWatchdogStateCollapse } = await import('./heartbeat');
    expect(detectWatchdogStateCollapse({ agentVersion: '1' }, undefined)).toBeNull();
    expect(detectWatchdogStateCollapse(null, undefined)).toBeNull();
    expect(detectWatchdogStateCollapse('not-an-object', undefined)).toBeNull();
  });
});

// ---------------------------------------------------------------------
// pendingReboot persistence
// ---------------------------------------------------------------------

describe('pendingReboot persistence', () => {
  // Device row used across all three tests — minimal fields the handler needs.
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    mainAgentSilentSince: null,
  };

  function setupMocks(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  it('persists pendingReboot=true from the main-agent heartbeat', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, pendingReboot: true }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.pendingReboot).toBe(true);
  });

  it('clears pendingReboot when the field is absent (old agents / post-reboot)', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy);

    // minimalHeartbeatBody has no pendingReboot key — simulates old agents and
    // post-reboot heartbeats where the flag was true before the reboot.
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.pendingReboot).toBe(false);
  });

  it('watchdog heartbeats never touch pendingReboot', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    // Watchdog device lookup needs lastSeenAt for the silence-detector.
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(
      selectChainResolving([{ ...deviceRow, lastSeenAt: new Date() }]),
    );
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Include pendingReboot in the payload to prove it is ignored by the
      // watchdog branch.
      body: JSON.stringify({ role: 'watchdog', agentVersion: '0.65.10', watchdogState: 'MONITORING', pendingReboot: true }),
    });

    expect(resp.status).toBe(200);
    expect(setSpy).toHaveBeenCalled();
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    // Guard that we captured the watchdog update (not a trivially-undefined
    // arg) before asserting the flag is absent from it.
    expect(updateArg).toHaveProperty('watchdogStatus');
    expect(updateArg).not.toHaveProperty('pendingReboot');
  });
});

// ---------------------------------------------------------------------
// outboundNetworkPolicyVersion capability handshake (Wave 6 Task 4, security
// remediation)
// ---------------------------------------------------------------------
describe('outboundNetworkPolicyVersion capability handshake (Wave 6)', () => {
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    mainAgentSilentSince: null,
  };

  async function setupMocks(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    // Dedupe cache is a module-global — reset it so a capability assertion in
    // one test can never inherit state left behind by another.
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  it('records version 1 from a capable heartbeat', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { outboundNetworkPolicyVersion: 1 },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.outboundNetworkPolicyVersion).toBe(1);
  });

  it('leaves version 0 when an old heartbeat omits securityCapabilities entirely', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    // minimalHeartbeatBody has no securityCapabilities key — simulates an
    // agent build that predates Wave 6 Task 4.
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.outboundNetworkPolicyVersion).toBe(0);
  });

  it('records version 0 for an unrecognized capability version rather than trusting it', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { outboundNetworkPolicyVersion: 2 },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.outboundNetworkPolicyVersion).toBe(0);
  });

  it('resets a previously-capable device back to 0 on a downgraded (old) heartbeat', async () => {
    // Same device row shape regardless of its PRIOR stored capability value —
    // the write is unconditional every heartbeat, not a merge against the
    // existing row, so what matters is what THIS heartbeat declares.
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.outboundNetworkPolicyVersion).toBe(0);
  });

  it('watchdog heartbeats never touch outboundNetworkPolicyVersion', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    vi.clearAllMocks();
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(
      selectChainResolving([{ ...deviceRow, lastSeenAt: new Date() }]),
    );
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'watchdog',
        agentVersion: '0.65.10',
        watchdogState: 'MONITORING',
        securityCapabilities: { outboundNetworkPolicyVersion: 1 },
      }),
    });

    expect(resp.status).toBe(200);
    expect(setSpy).toHaveBeenCalled();
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).toHaveProperty('watchdogStatus');
    expect(updateArg).not.toHaveProperty('outboundNetworkPolicyVersion');
  });

  // ---------------------------------------------------------------------
  // #3409 PR4a — scriptSecretEnvVersion capability handshake. Same contract as
  // outboundNetworkPolicyVersion above (explicit version, non-sticky) because
  // an agent that ignores `secretEnv` runs the script with the credential env
  // var UNSET — anonymous access, auth fallback, or a destructive operation
  // against the wrong target. PR4c gates dispatch on this value.
  // ---------------------------------------------------------------------
  it('records scriptSecretEnvVersion 1 from a capable heartbeat', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { scriptSecretEnvVersion: 1 },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.scriptSecretEnvVersion).toBe(1);
  });

  it('records scriptSecretEnvVersion 0 when the heartbeat omits it (old build)', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.scriptSecretEnvVersion).toBe(0);
  });

  it('reports scriptSecretEnvVersion back down to 0 on a downgrade (non-sticky)', async () => {
    // The write is unconditional every heartbeat, so a build that stops
    // declaring the capability cannot leave a stale claim the PR4c dispatch
    // gate would wrongly trust.
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, securityCapabilities: {} }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.scriptSecretEnvVersion).toBe(0);
  });

  it('records scriptSecretEnvVersion 0 for an unrecognized version rather than trusting it', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { scriptSecretEnvVersion: 99 },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.scriptSecretEnvVersion).toBe(0);
  });

  it('a malformed capability value does not 400 the whole heartbeat', async () => {
    // Informational field: a bad value drops the object (.catch) rather than
    // rejecting a heartbeat the fleet depends on.
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { scriptSecretEnvVersion: 'yes' },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.scriptSecretEnvVersion).toBe(0);
  });

  it('drops malformed PAM reconciliation telemetry without dropping capability versions', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: {
          peripheralPolicyProtocolVersion: 2,
          pamLifetimeProtocolVersion: 2,
          pamReconciliation: {
            unresolvedCount: -1,
            quarantinedCount: 0,
            awaitingAcknowledgementCount: 0,
          },
        },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.peripheralPolicyProtocolVersion).toBe(2);
    expect(updateArg.pamLifetimeProtocolVersion).toBe(2);
  });

  it.each([
    {
      name: 'recognized exact integers',
      capabilities: { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 },
      expectedPeripheral: 2,
      expectedRollback: 1,
      expectedPam: 2,
    },
    {
      name: 'omitted capability object',
      capabilities: undefined,
      expectedPeripheral: 0,
      expectedRollback: 0,
      expectedPam: 0,
    },
    {
      name: 'explicit zero downgrade',
      capabilities: { peripheralPolicyProtocolVersion: 0, rollbackProtocolVersion: 0, pamLifetimeProtocolVersion: 0 },
      expectedPeripheral: 0,
      expectedRollback: 0,
      expectedPam: 0,
    },
    {
      name: 'unknown integer versions',
      capabilities: { peripheralPolicyProtocolVersion: 3, rollbackProtocolVersion: 2, pamLifetimeProtocolVersion: 3 },
      expectedPeripheral: 0,
      expectedRollback: 0,
      expectedPam: 0,
    },
    {
      name: 'fractional versions',
      capabilities: { peripheralPolicyProtocolVersion: 2.5, rollbackProtocolVersion: 1.5, pamLifetimeProtocolVersion: 2.5 },
      expectedPeripheral: 0,
      expectedRollback: 0,
      expectedPam: 0,
    },
    {
      name: 'string versions',
      capabilities: { peripheralPolicyProtocolVersion: '2', rollbackProtocolVersion: '1', pamLifetimeProtocolVersion: '2' },
      expectedPeripheral: 0,
      expectedRollback: 0,
      expectedPam: 0,
    },
  ])('persists tolerant non-sticky control protocol capabilities: $name', async ({
    capabilities,
    expectedPeripheral,
    expectedRollback,
    expectedPam,
  }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const body = capabilities === undefined
      ? minimalHeartbeatBody
      : { ...minimalHeartbeatBody, securityCapabilities: capabilities };
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.peripheralPolicyProtocolVersion).toBe(expectedPeripheral);
    expect(updateArg.rollbackProtocolVersion).toBe(expectedRollback);
    expect(updateArg.pamLifetimeProtocolVersion).toBe(expectedPam);
  });

  it.each([
    { capabilities: { pamLifetimeProtocolVersion: 0, pamReconciliationResetProtocolVersion: 1 }, expected: 1 },
    { capabilities: undefined, expected: 0 },
    { capabilities: {}, expected: 0 },
    { capabilities: { pamReconciliationResetProtocolVersion: 0 }, expected: 0 },
    { capabilities: { pamReconciliationResetProtocolVersion: 2 }, expected: 0 },
    { capabilities: { pamReconciliationResetProtocolVersion: 1.5 }, expected: 0 },
    { capabilities: { pamReconciliationResetProtocolVersion: '1' }, expected: 0 },
  ])('rewrites the independent PAM reset capability without stale or inferred support: %j', async ({ capabilities, expected }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);
    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, securityCapabilities: capabilities }),
    });
    expect(response.status).toBe(200);
    const update = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(update.pamReconciliationResetProtocolVersion).toBe(expected);
    expect(update.pamLifetimeProtocolVersion).toBe(0);
  });

  // #8928 — the user-outcome notice capability is same-heartbeat, non-sticky
  // truth like every other protocol column. #10190 W07 adds version 2 (the
  // agent also decodes decidedBy on pam_apply_v2); anything but 1 or 2 is 0.
  it.each([
    [1, 1], [0, 0], [2, 2], [3, 0], ['1', 0], ['2', 0], [undefined, 0], [1.5, 0], [null, 0],
  ])('normalizePamUserNotifyProtocolVersion(%j) === %j', (input, expected) => {
    expect(normalizePamUserNotifyProtocolVersion(input)).toBe(expected);
  });

  it.each([
    { capabilities: { pamUserNotifyProtocolVersion: 1 }, expected: 1 },
    { capabilities: undefined, expected: 0 },
    { capabilities: {}, expected: 0 },
    { capabilities: { pamUserNotifyProtocolVersion: 0 }, expected: 0 },
    { capabilities: { pamUserNotifyProtocolVersion: 2 }, expected: 2 },
    { capabilities: { pamUserNotifyProtocolVersion: 3 }, expected: 0 },
  ])('rewrites the PAM user-notify capability every beat: %j', async ({ capabilities, expected }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);
    const response = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, securityCapabilities: capabilities }),
    });
    expect(response.status).toBe(200);
    const update = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(update.pamUserNotifyProtocolVersion).toBe(expected);
  });

  // #5537 — desktopFenceProtocolVersion is recorded non-sticky on
  // every beat exactly like revocationLeaseProtocolVersion — omitted, zero,
  // unknown, fractional and string values all persist as 0 so an agent
  // downgrade stops the fence gate trusting a stale claim.
  it.each([
    { name: 'recognized version 1', capabilities: { desktopFenceProtocolVersion: 1, revocationLeaseProtocolVersion: 1 }, expectedFence: 1, expectedLease: 1 },
    { name: 'omitted capability object', capabilities: undefined, expectedFence: 0, expectedLease: 0 },
    { name: 'omitted fence key (pre-W06 agent)', capabilities: { revocationLeaseProtocolVersion: 1 }, expectedFence: 0, expectedLease: 1 },
    { name: 'explicit zero downgrade', capabilities: { desktopFenceProtocolVersion: 0, revocationLeaseProtocolVersion: 0 }, expectedFence: 0, expectedLease: 0 },
    { name: 'unknown integer version', capabilities: { desktopFenceProtocolVersion: 2, revocationLeaseProtocolVersion: 1 }, expectedFence: 0, expectedLease: 1 },
    { name: 'fractional version', capabilities: { desktopFenceProtocolVersion: 1.5, revocationLeaseProtocolVersion: 1 }, expectedFence: 0, expectedLease: 1 },
    { name: 'string version', capabilities: { desktopFenceProtocolVersion: '1', revocationLeaseProtocolVersion: 1 }, expectedFence: 0, expectedLease: 1 },
  ])('persists tolerant non-sticky desktop fence capability: $name', async ({
    capabilities,
    expectedFence,
    expectedLease,
  }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const body = capabilities === undefined
      ? minimalHeartbeatBody
      : { ...minimalHeartbeatBody, securityCapabilities: capabilities };
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.desktopFenceProtocolVersion).toBe(expectedFence);
    expect(updateArg.revocationLeaseProtocolVersion).toBe(expectedLease);
  });

  // desktopWsFenceProtocolVersion: agents that honour the start fence on the
  // WebSocket desktop fallback advertise it. The server accepts it and does not
  // act on it yet (no column, no gate). It must never cost the beat or the
  // other capabilities it carries, whatever its value.
  it.each([
    { name: 'recognized version 1', value: 1 },
    { name: 'unknown future version', value: 7 },
    { name: 'malformed string', value: 'yes' },
  ])('accepts the WebSocket start-fence capability without dropping other capabilities: $name', async ({ value }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: {
          desktopFenceProtocolVersion: 1,
          revocationLeaseProtocolVersion: 1,
          desktopWsFenceProtocolVersion: value,
        },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.desktopFenceProtocolVersion).toBe(1);
    expect(updateArg.revocationLeaseProtocolVersion).toBe(1);
    expect(updateArg).not.toHaveProperty('desktopWsFenceProtocolVersion');
  });

  // consentPromptProtocolVersion: same non-sticky contract — the server must
  // be able to tell whether this build honors a `prompt` block on a desktop
  // stream start, and an agent that stops reporting it (old build, or a
  // downgrade) must self-heal back to capability 0 so a policy requiring
  // consent/notification is refused rather than silently started unfenced.
  it.each([
    { name: 'recognized version 1', capabilities: { consentPromptProtocolVersion: 1 }, expected: 1 },
    { name: 'recognized version 2 (reports whether the prompt was shown and answered)', capabilities: { consentPromptProtocolVersion: 2 }, expected: 2 },
    { name: 'omitted capability object', capabilities: undefined, expected: 0 },
    { name: 'omitted key (pre-consent-gate agent)', capabilities: {}, expected: 0 },
    { name: 'explicit zero downgrade', capabilities: { consentPromptProtocolVersion: 0 }, expected: 0 },
    { name: 'unknown integer version', capabilities: { consentPromptProtocolVersion: 3 }, expected: 0 },
    { name: 'fractional version', capabilities: { consentPromptProtocolVersion: 1.5 }, expected: 0 },
    { name: 'string version', capabilities: { consentPromptProtocolVersion: '1' }, expected: 0 },
  ])('persists tolerant non-sticky consent-prompt capability: $name', async ({
    capabilities,
    expected,
  }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const body = capabilities === undefined
      ? minimalHeartbeatBody
      : { ...minimalHeartbeatBody, securityCapabilities: capabilities };
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.consentPromptProtocolVersion).toBe(expected);
  });

  // workloadInventoryProtocolVersion: same non-sticky contract as the other
  // capability counters. Only the exact integer 1 is recorded; an agent that
  // stops reporting it (old build, downgrade) self-heals back to 0.
  it.each([
    { name: 'recognized version 1', capabilities: { workloadInventoryProtocolVersion: 1 }, expected: 1 },
    { name: 'omitted capability object', capabilities: undefined, expected: 0 },
    { name: 'omitted key (pre-collector agent)', capabilities: {}, expected: 0 },
    { name: 'explicit zero downgrade', capabilities: { workloadInventoryProtocolVersion: 0 }, expected: 0 },
    { name: 'unknown integer version', capabilities: { workloadInventoryProtocolVersion: 2 }, expected: 0 },
    { name: 'fractional version', capabilities: { workloadInventoryProtocolVersion: 1.5 }, expected: 0 },
    { name: 'string version', capabilities: { workloadInventoryProtocolVersion: '1' }, expected: 0 },
  ])('persists tolerant non-sticky workload-inventory capability: $name', async ({ capabilities, expected }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const body = capabilities === undefined
      ? minimalHeartbeatBody
      : { ...minimalHeartbeatBody, securityCapabilities: capabilities };
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.workloadInventoryProtocolVersion).toBe(expected);
  });

  // The backup helper's brokered-read protocol is a TOP-LEVEL heartbeat field
  // (not inside securityCapabilities), reported from the INSTALLED helper and
  // recorded non-sticky on every beat: omitted, lower, unknown, fractional and
  // string values all persist as 0 so a helper downgrade stops delivery of
  // storage sessions on the next beat.
  it.each([
    { name: 'recognized version 1', extra: { backupReadProtocolVersion: 1 }, expected: 1 },
    { name: 'omitted (older helper or agent)', extra: {}, expected: 0 },
    { name: 'explicit zero downgrade', extra: { backupReadProtocolVersion: 0 }, expected: 0 },
    { name: 'unknown future version', extra: { backupReadProtocolVersion: 2 }, expected: 0 },
    { name: 'fractional version', extra: { backupReadProtocolVersion: 1.5 }, expected: 0 },
    { name: 'string version', extra: { backupReadProtocolVersion: '1' }, expected: 0 },
    { name: 'nested in securityCapabilities is not the field', extra: { securityCapabilities: { backupReadProtocolVersion: 1 } }, expected: 0 },
  ])('persists the non-sticky backup read protocol version: $name', async ({ extra, expected }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...extra }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.backupReadProtocolVersion).toBe(expected);
  });

  // The integrity and write protocols follow the same top-level, non-sticky
  // contract as the read protocol: only versions this server implements are
  // stored, anything else (including omission by an older agent) is 0.
  it.each([
    { name: 'recognized versions', extra: { backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 1 }, integrity: 2, write: 1 },
    { name: 'integrity version 1', extra: { backupIntegrityProtocolVersion: 1 }, integrity: 1, write: 0 },
    { name: 'omitted (older helper or agent)', extra: {}, integrity: 0, write: 0 },
    { name: 'write version 2 (honours a Hyper-V staging location, #13128)', extra: { backupWriteProtocolVersion: 2 }, integrity: 0, write: 2 },
    { name: 'unknown future versions', extra: { backupIntegrityProtocolVersion: 3, backupWriteProtocolVersion: 3 }, integrity: 0, write: 0 },
    { name: 'fractional and string versions', extra: { backupIntegrityProtocolVersion: 1.5, backupWriteProtocolVersion: '1' }, integrity: 0, write: 0 },
    { name: 'negative versions', extra: { backupIntegrityProtocolVersion: -1, backupWriteProtocolVersion: -1 }, integrity: 0, write: 0 },
    {
      name: 'nested in securityCapabilities is not the field',
      extra: { securityCapabilities: { backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 1 } },
      integrity: 0,
      write: 0,
    },
  ])('persists the non-sticky backup integrity and write protocol versions: $name', async ({ extra, integrity, write }) => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...extra }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.backupIntegrityProtocolVersion).toBe(integrity);
    expect(updateArg.backupWriteProtocolVersion).toBe(write);
  });
});

// ---------------------------------------------------------------------
// agentEdition / migrationRequired persistence (self-healing, migration
// banner Task 2). Modeled on the outboundNetworkPolicyVersion capability
// handshake above: both fields are written UNCONDITIONALLY every beat, so an
// omitted field resets to its default rather than leaving a stale value.
// ---------------------------------------------------------------------
describe('agentEdition / migrationRequired persistence (self-healing)', () => {
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    mainAgentSilentSince: null,
  };

  async function setupMocks(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  it('persists agentEdition + migrationRequired from the heartbeat', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        agentEdition: 'hosted',
        migrationRequired: true,
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.agentEdition).toBe('hosted');
    expect(updateArg.migrationRequired).toBe(true);
  });

  it('self-heals to null/false when a later heartbeat omits the fields', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    await setupMocks(setSpy);

    // minimalHeartbeatBody carries neither key — simulates an agent that
    // previously reported agentEdition/migrationRequired but no longer does
    // (or an old agent that never did). The write must be unconditional so
    // this beat clears any stale value rather than leaving it sticky.
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.agentEdition).toBeNull();
    expect(updateArg.migrationRequired).toBe(false);
  });

  it('watchdog heartbeats never touch agentEdition/migrationRequired', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    vi.clearAllMocks();
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(
      selectChainResolving([{ ...deviceRow, lastSeenAt: new Date() }]),
    );
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'watchdog',
        agentVersion: '0.65.10',
        watchdogState: 'MONITORING',
        agentEdition: 'hosted',
        migrationRequired: true,
      }),
    });

    expect(resp.status).toBe(200);
    expect(setSpy).toHaveBeenCalled();
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).toHaveProperty('watchdogStatus');
    expect(updateArg).not.toHaveProperty('agentEdition');
    expect(updateArg).not.toHaveProperty('migrationRequired');
  });
});

// ---------------------------------------------------------------------
// watchdogEdition persistence (#4297). The column records what the watchdog
// reported about ITSELF, paired with the watchdog_version it reported in the
// same beat; it must never outlive the build it describes.
// ---------------------------------------------------------------------
describe('watchdogEdition persistence (#4297)', () => {
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    watchdogVersion: '0.65.10',
    watchdogEdition: 'hosted',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    mainAgentSilentSince: null,
  };

  async function setup(row: Record<string, unknown> = deviceRow) {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    vi.clearAllMocks();
    const { resetWatchdogRestartLogCacheForTests } = await import('./heartbeat');
    resetWatchdogRestartLogCacheForTests();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([row]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
    return setSpy;
  }

  function firstSet(setSpy: ReturnType<typeof vi.fn>): Record<string, unknown> {
    return (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
  }

  function watchdogBeat(extra: Record<string, unknown> = {}) {
    return buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'watchdog', agentVersion: '0.66.0', watchdogState: 'MONITORING', ...extra }),
    });
  }

  function mainBeat(extra: Record<string, unknown> = {}) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...extra }),
    });
  }

  it('a watchdog beat writes its reported edition together with its version', async () => {
    const setSpy = await setup({ ...deviceRow, lastSeenAt: new Date(), watchdogEdition: null });
    const resp = await watchdogBeat({ agentEdition: 'self-host' });
    expect(resp.status).toBe(200);
    expect(firstSet(setSpy)).toMatchObject({ watchdogVersion: '0.66.0', watchdogEdition: 'self-host' });
  });

  it('a SILENT watchdog beat clears the stored edition — the build at this version has not reported one', async () => {
    const setSpy = await setup({ ...deviceRow, lastSeenAt: new Date() });
    const resp = await watchdogBeat();
    expect(resp.status).toBe(200);
    const update = firstSet(setSpy);
    expect(update.watchdogVersion).toBe('0.66.0');
    expect(update).toHaveProperty('watchdogEdition', null);
  });

  it('a main-agent beat reporting a DIFFERENT installed watchdog version clears the stored edition', async () => {
    const setSpy = await setup();
    const resp = await mainBeat({ watchdogVersion: '0.64.0' });
    expect(resp.status).toBe(200);
    const update = firstSet(setSpy);
    expect(update.watchdogVersion).toBe('0.64.0');
    expect(update).toHaveProperty('watchdogEdition', null);
  });

  it('a main-agent beat reporting the SAME watchdog version leaves the stored edition alone', async () => {
    const setSpy = await setup();
    const resp = await mainBeat({ watchdogVersion: '0.65.10' });
    expect(resp.status).toBe(200);
    expect(firstSet(setSpy)).not.toHaveProperty('watchdogEdition');
  });

  it('a main-agent beat without a watchdog version (old agent) leaves the stored edition alone', async () => {
    const setSpy = await setup();
    const resp = await mainBeat();
    expect(resp.status).toBe(200);
    expect(firstSet(setSpy)).not.toHaveProperty('watchdogEdition');
  });
});

// ---------------------------------------------------------------------
// batteryStatus persistence (#2142)
// ---------------------------------------------------------------------

describe('batteryStatus persistence', () => {
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    mainAgentSilentSince: null,
  };

  function setupMocks(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  it('persists a battery snapshot, stamping reportedAt and keeping only sent fields', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        battery: { present: true, percent: 85, chargingState: 'discharging', pluggedIn: false, timeRemainingMinutes: 150 },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    const battery = updateArg.batteryStatus as Record<string, unknown>;
    expect(battery).toMatchObject({
      present: true,
      percent: 85,
      chargingState: 'discharging',
      pluggedIn: false,
      timeRemainingMinutes: 150,
    });
    // reportedAt is stamped server-side; timeToFull was never sent so it is absent.
    expect(typeof battery.reportedAt).toBe('string');
    expect(battery).not.toHaveProperty('timeToFullMinutes');
  });

  it('persists a charging snapshot with timeToFullMinutes', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        battery: { present: true, percent: 60, chargingState: 'charging', pluggedIn: true, timeToFullMinutes: 45 },
      }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    const battery = updateArg.batteryStatus as Record<string, unknown>;
    expect(battery).toMatchObject({ present: true, chargingState: 'charging', pluggedIn: true, timeToFullMinutes: 45 });
    expect(battery).not.toHaveProperty('timeRemainingMinutes');
  });

  it('records a no-battery desktop as { present: false }', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, battery: { present: false, pluggedIn: true } }),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    const battery = updateArg.batteryStatus as Record<string, unknown>;
    expect(battery.present).toBe(false);
    expect(battery.pluggedIn).toBe(true);
    expect(battery).not.toHaveProperty('percent');
  });

  it('leaves batteryStatus untouched when the agent omits battery (old agent)', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).not.toHaveProperty('batteryStatus');
  });
});

// ---------------------------------------------------------------------
// uninstallIntentAt clearing (#2764 — Task 5)
// ---------------------------------------------------------------------

describe('uninstallIntentAt clearing (#2764)', () => {
  const deviceRowWithIntent = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    mainAgentSilentSince: null,
    uninstallIntentAt: new Date('2026-08-01T00:00:00Z'),
  };

  function setupMocks(setSpy: ReturnType<typeof vi.fn>, deviceRow: Record<string, unknown>) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  it('clears a previously-set uninstallIntentAt unconditionally', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy, deviceRowWithIntent);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).toHaveProperty('uninstallIntentAt', null);
  });

  it('writes uninstallIntentAt: null even when the row had no intent set (steady-state beat)', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    setupMocks(setSpy, { ...deviceRowWithIntent, uninstallIntentAt: null });

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).toHaveProperty('uninstallIntentAt', null);
  });
});

describe('normalizeRetainStateProtocolVersion (#8616)', () => {
  it('maps exactly the number 1 to 1 and everything else to 0', () => {
    expect(normalizeRetainStateProtocolVersion(1)).toBe(1);
    for (const v of [0, 2, -1, 1.5, '1', true, null, undefined, {}, [1], NaN]) {
      expect(normalizeRetainStateProtocolVersion(v)).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------
// PAM config delivery (#uacInterceptionEnabled in heartbeat response)
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — uacInterceptionEnabled delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Device lookup → returns a row
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'windows',
          osVersion: 'Windows 11',
          osBuild: null,
          architecture: 'amd64',
          agentVersion: '0.70.0',
          deviceRole: 'workstation',
          deviceRoleSource: 'auto',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );

    // db.update for devices → no return needed
    updateMock.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => whereResultWithReturning()),
      })),
    });

    // db.insert for deviceMetrics → no return
    insertMock.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });

    // Any further selects → empty
    selectMock.mockReturnValue(selectChainResolving([]));

    getActiveTrustKeysetMock.mockResolvedValue([]);
  });

  it('delivers uacInterceptionEnabled: false when buildPamConfigUpdate returns false', async () => {
    // buildPamConfigUpdate mock returns { uacInterceptionEnabled: false } from vi.mock factory above
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.uacInterceptionEnabled).toBe(false);
  });

  it('fails closed to uacInterceptionEnabled=false when the pam resolver throws (opt-in)', async () => {
    const { buildPamConfigUpdate } = await import('./helpers');
    vi.mocked(buildPamConfigUpdate).mockRejectedValueOnce(new Error('boom'));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.uacInterceptionEnabled).toBe(false);
  });

  it('includes patch_source_settings in configUpdate when enforcement is enabled (#1872)', async () => {
    const { buildPatchSourceConfigUpdate } = await import('./helpers');
    vi.mocked(buildPatchSourceConfigUpdate).mockResolvedValueOnce({ exclusiveWindowsUpdate: true });

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.patch_source_settings).toEqual({ exclusiveWindowsUpdate: true });
  });

  it('omits patch_source_settings when the patch resolver throws (no unintended revert)', async () => {
    const { buildPatchSourceConfigUpdate } = await import('./helpers');
    vi.mocked(buildPatchSourceConfigUpdate).mockRejectedValueOnce(new Error('boom'));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.patch_source_settings).toBeUndefined();
  });

  it('includes feature_update_settings in configUpdate with snake_case pin fields', async () => {
    const { buildFeatureUpdateConfigUpdate } = await import('./featureUpdateConfig');
    vi.mocked(buildFeatureUpdateConfigUpdate).mockResolvedValueOnce({ mode: 'pin', product: 'windows-11', targetVersion: '25H2' });

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.feature_update_settings).toEqual({ mode: 'pin', product: 'windows-11', target_version: '25H2' });
  });

  it('omits feature_update_settings when its resolver throws (the agent keeps its last policy)', async () => {
    const { buildFeatureUpdateConfigUpdate } = await import('./featureUpdateConfig');
    vi.mocked(buildFeatureUpdateConfigUpdate).mockRejectedValueOnce(new Error('boom'));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.feature_update_settings).toBeUndefined();
  });

  describe('warranty_settings (#5511 observe-first §1)', () => {
    // The mocked agent's partner. Test-only; the canary partner is never named.
    const AGENT_PARTNER = 'partner-1';
    const OFF = { hp_cmsl_enabled: false, hp_cmsl_mode: 'off', hp_cmsl_tiers: [] };

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function warrantyBlock(optedIn: boolean): Promise<unknown> {
      const { buildWarrantyConfigUpdate } = await import('./helpers');
      vi.mocked(buildWarrantyConfigUpdate).mockResolvedValueOnce({ hpCmslOptedIn: optedIn });
      const resp = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(minimalHeartbeatBody),
      });
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as Record<string, unknown>;
      return (body.configUpdate as Record<string, unknown> | null)?.warranty_settings;
    }

    it('is off for a partner outside the canary list even with current consent', async () => {
      vi.stubEnv('BREEZE_VENDOR_CANARY_PARTNER_IDS', '00000000-0000-4000-8000-0000000000c2');
      expect(await warrantyBlock(true)).toEqual(OFF);
    });

    it('is observe for the canary partner with current-EULA consent, and never enables CMSL', async () => {
      vi.stubEnv('BREEZE_VENDOR_CANARY_PARTNER_IDS', AGENT_PARTNER);
      // Snake_case INSIDE the block too — contract D6 pins the wire shape.
      expect(await warrantyBlock(true)).toEqual({ hp_cmsl_enabled: false, hp_cmsl_mode: 'observe', hp_cmsl_tiers: [] });
    });

    it('is off for the canary partner without effective consent (none, or a stale EULA)', async () => {
      vi.stubEnv('BREEZE_VENDOR_CANARY_PARTNER_IDS', AGENT_PARTNER);
      expect(await warrantyBlock(false)).toEqual(OFF);
    });

    it('is off when hp_warranty:hp is disabled', async () => {
      vi.stubEnv('BREEZE_VENDOR_CANARY_PARTNER_IDS', AGENT_PARTNER);
      vi.stubEnv('BREEZE_VENDOR_CANARY_DISABLED', 'hp_warranty:hp');
      expect(await warrantyBlock(true)).toEqual(OFF);
    });

    it.each([true, false])(
      'always sends every field, valid against the shared wire schema (opted in: %s)',
      async (optedIn) => {
        vi.stubEnv('BREEZE_VENDOR_CANARY_PARTNER_IDS', AGENT_PARTNER);
        const { warrantySettingsWireSchema } = await import('@breeze/shared/validators');
        const block = await warrantyBlock(optedIn);
        expect(Object.keys(block as object).sort()).toEqual(['hp_cmsl_enabled', 'hp_cmsl_mode', 'hp_cmsl_tiers']);
        expect(warrantySettingsWireSchema.safeParse(block).success).toBe(true);
        // hp_cmsl_enabled is false unless act: an older agent's persisted true is revoked.
        expect((block as { hp_cmsl_enabled: boolean }).hp_cmsl_enabled).toBe(false);
      },
    );
  });

  it('omits warranty_settings entirely when the warranty resolver throws (no unintended revocation)', async () => {
    const { buildWarrantyConfigUpdate } = await import('./helpers');
    vi.mocked(buildWarrantyConfigUpdate).mockRejectedValueOnce(new Error('boom'));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.warranty_settings).toBeUndefined();
  });

  it('delivers wake_on_lan_settings enabled=false with no wake_on_lan policy (configure off, no firmware writes)', async () => {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.wake_on_lan_settings).toEqual({
      enabled: false,
      configure_settings: false,
      firmware_writes: [],
      observe_vendors: [],
    });
  });

  it('delivers wake_on_lan_settings enabled=true when a wake_on_lan policy resolves', async () => {
    const { buildWakeOnLanConfigUpdate } = await import('./helpers');
    vi.mocked(buildWakeOnLanConfigUpdate).mockResolvedValueOnce({ enabled: true, configureSettings: false, firmwareWrites: [], observeVendors: [] });
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.wake_on_lan_settings).toEqual({
      enabled: true,
      configure_settings: false,
      firmware_writes: [],
      observe_vendors: [],
    });
  });

  // Observe-first amendment §1: the list rides the existing block, snake_case,
  // resolved for the authenticated agent's partner.
  it('delivers observe_vendors from the builder, resolved for the agent partner', async () => {
    const { buildWakeOnLanConfigUpdate } = await import('./helpers');
    vi.mocked(buildWakeOnLanConfigUpdate).mockClear();
    vi.mocked(buildWakeOnLanConfigUpdate).mockResolvedValueOnce({
      enabled: true, configureSettings: false, firmwareWrites: [], observeVendors: ['hp', 'lenovo'],
    });
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.wake_on_lan_settings).toEqual({
      enabled: true,
      configure_settings: false,
      firmware_writes: [],
      observe_vendors: ['hp', 'lenovo'],
    });
    expect(vi.mocked(buildWakeOnLanConfigUpdate).mock.calls[0]?.[2]).toBe('partner-1');
  });

  it('runs the wake_on_lan builder inside withDbTransaction so a failing fallback query cannot poison the request transaction', async () => {
    const { buildWakeOnLanConfigUpdate } = await import('./helpers');
    const { buildWarrantyConfigUpdate } = await import('./helpers');
    callOrder.length = 0;
    // Marker immediately before the wake builder's call site, so the adjacent
    // 'savepoint' entry can only come from the wake builder's own wrapper.
    vi.mocked(buildWarrantyConfigUpdate).mockImplementationOnce(async () => {
      callOrder.push('warranty:ran');
      return null as never;
    });
    vi.mocked(buildWakeOnLanConfigUpdate).mockImplementationOnce(async () => {
      callOrder.push('wakeBuilder:ran');
      return { enabled: false, configureSettings: false as const, firmwareWrites: [] as string[], observeVendors: [] as string[] };
    });
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    const ran = callOrder.indexOf('wakeBuilder:ran');
    expect(callOrder.slice(ran - 2, ran + 1)).toEqual(['warranty:ran', 'savepoint', 'wakeBuilder:ran']);
  });

  it('omits wake_on_lan_settings entirely when the resolver throws (agent keeps its state)', async () => {
    const { buildWakeOnLanConfigUpdate } = await import('./helpers');
    vi.mocked(buildWakeOnLanConfigUpdate).mockRejectedValueOnce(new Error('boom'));
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.wake_on_lan_settings).toBeUndefined();
  });

  it('delivers onedrive_helper_settings: plan inside the policy context, Graph phase after it commits (#8142)', async () => {
    const helpers = await import('./helpers');
    const settings = {
      base: {
        silentAccountConfig: true, filesOnDemand: true, kfmSilentOptIn: false,
        kfmFolders: [], kfmBlockOptOut: false, tenantAssociationId: null, restartOnChange: true,
      },
      libraries: [{
        libraryId: 'lib-1', displayName: 'Docs', siteUrl: null, targetingMode: 'graph_group',
        groupId: 'g-1', groupName: null, hiveScope: 'hkcu', allowedUpns: ['u@contoso.com'],
      }],
    };
    const plan = { deviceId: 'device-1', orgId: 'org-1' };
    callOrder.length = 0;
    vi.mocked(helpers.loadOnedriveHelperConfigPlan).mockImplementationOnce(async () => {
      callOrder.push('onedrive:plan');
      return plan as never;
    });
    vi.mocked(helpers.finishOnedriveHelperConfig).mockImplementationOnce(async () => {
      callOrder.push('onedrive:finish');
      return settings as never;
    });
    vi.mocked(helpers.buildPatchSourceConfigUpdate).mockResolvedValueOnce({ exclusiveWindowsUpdate: true });

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const configUpdate = ((await resp.json()) as Record<string, any>).configUpdate as Record<string, unknown>;
    // The exact wire key the agent reads — a rename here darkens the feature fleet-wide.
    expect(configUpdate.onedrive_helper_settings).toEqual(settings);
    // And the merge must compose, not replace, the other config.
    expect(configUpdate.patch_source_settings).toEqual({ exclusiveWindowsUpdate: true });
    expect(helpers.finishOnedriveHelperConfig).toHaveBeenCalledWith(plan);
    // #1105: the plan is built inside the policy context; Graph runs only after it is released.
    const policyOpened = callOrder.lastIndexOf('dbContext:opened');
    const policyReleased = callOrder.lastIndexOf('dbContext:released');
    expect(callOrder.indexOf('onedrive:plan')).toBeGreaterThan(policyOpened);
    expect(callOrder.indexOf('onedrive:plan')).toBeLessThan(policyReleased);
    expect(callOrder.indexOf('onedrive:finish')).toBeGreaterThan(policyReleased);
  });

  it('omits onedrive_helper_settings when the DB phase throws — other config intact', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.loadOnedriveHelperConfigPlan).mockRejectedValueOnce(new Error('libraries read failed'));
    vi.mocked(helpers.buildPatchSourceConfigUpdate).mockResolvedValueOnce({ exclusiveWindowsUpdate: true });
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    const configUpdate = ((await resp.json()) as Record<string, any>).configUpdate as Record<string, unknown>;
    expect(configUpdate.onedrive_helper_settings).toBeUndefined();
    expect(configUpdate.patch_source_settings).toEqual({ exclusiveWindowsUpdate: true });
    expect(helpers.finishOnedriveHelperConfig).not.toHaveBeenCalled();
  });

  it('omits onedrive_helper_settings when the Graph phase throws — other config intact', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.loadOnedriveHelperConfigPlan).mockResolvedValueOnce({ deviceId: 'device-1' } as never);
    vi.mocked(helpers.finishOnedriveHelperConfig).mockRejectedValueOnce(new Error('graph down'));
    vi.mocked(helpers.buildPatchSourceConfigUpdate).mockResolvedValueOnce({ exclusiveWindowsUpdate: true });
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    const configUpdate = ((await resp.json()) as Record<string, any>).configUpdate as Record<string, unknown>;
    expect(configUpdate.onedrive_helper_settings).toBeUndefined();
    expect(configUpdate.patch_source_settings).toEqual({ exclusiveWindowsUpdate: true });
  });

  // #2930 coverage gap — event_log_settings and monitoring_settings were only
  // ever exercised via their vi.fn(() => undefined) defaults; the delivery and
  // resolver-throws paths were untested even though patch_source_settings
  // (the sibling resolver in the same shared policy-config block) had both.
  it('includes event_log_settings in configUpdate when the resolver succeeds', async () => {
    const { buildEventLogConfigUpdate } = await import('./helpers');
    const settings = {
      max_events_per_cycle: 250,
      collect_categories: ['security', 'system'],
      minimum_level: 'warning',
      collection_interval_minutes: 15,
      application_providers: [],
    };
    vi.mocked(buildEventLogConfigUpdate).mockResolvedValueOnce(settings);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.event_log_settings).toEqual(settings);
  });

  it('omits event_log_settings when the resolver throws (no unintended revert)', async () => {
    const { buildEventLogConfigUpdate } = await import('./helpers');
    vi.mocked(buildEventLogConfigUpdate).mockRejectedValueOnce(new Error('boom'));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.event_log_settings).toBeUndefined();
  });

  it('delivers hardware settings from the post-scoped policy block', async () => {
    const { buildHardwareMonitoringConfigUpdate } = await import('./helpers');
    vi.mocked(buildHardwareMonitoringConfigUpdate).mockResolvedValueOnce({ enabled: false, poll_interval_minutes: 20, disk_health_interval_minutes: 120 });
    const res = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, any>).configUpdate.hardware_monitoring_settings).toEqual({ enabled: false, poll_interval_minutes: 20, disk_health_interval_minutes: 120 });
  });

  it('omits hardware settings when its resolver fails', async () => {
    const { buildHardwareMonitoringConfigUpdate } = await import('./helpers');
    vi.mocked(buildHardwareMonitoringConfigUpdate).mockRejectedValueOnce(new Error('resolver unavailable'));
    const res = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, any>).configUpdate ?? {}).not.toHaveProperty('hardware_monitoring_settings');
  });

  it('delivers time settings after releasing org scope inside the post-commit policy context', async () => {
    const { buildTimeSyncConfigUpdate } = await import('./helpers');
    const payload = {
      enforce_ntp: false,
      ntp_servers: [],
      poll_interval_minutes: 60,
      timezone: { expected_windows_id: null, auto_fix: false },
      fingerprint: 'sha256:test',
    };
    callOrder.length = 0;
    vi.mocked(buildTimeSyncConfigUpdate).mockImplementationOnce(async () => {
      expect(callOrder).toContain('dbContext:released');
      expect(callOrder.lastIndexOf('dbContext:opened')).toBeGreaterThan(callOrder.lastIndexOf('dbContext:released'));
      return payload;
    });
    const res = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, any>).configUpdate.time_sync_settings).toEqual(payload);
    expect(buildTimeSyncConfigUpdate).toHaveBeenCalledTimes(1);
  });

  it('omits time settings on resolver failure while preserving the heartbeat', async () => {
    const { buildTimeSyncConfigUpdate } = await import('./helpers');
    vi.mocked(buildTimeSyncConfigUpdate).mockRejectedValueOnce(new Error('policy read failed'));
    const res = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, any>).configUpdate ?? {}).not.toHaveProperty('time_sync_settings');
  });

  it('delivers workload inventory settings under the shared system context', async () => {
    const { buildWorkloadInventoryConfigUpdate } = await import('./helpers');
    const payload = {
      enabled: false,
      docker_enabled: true,
      podman_enabled: true,
      hyperv_enabled: true,
      proxmox_enabled: true,
      interval_minutes: 60,
      accepts_image_provenance: true as const,
    };
    vi.mocked(buildWorkloadInventoryConfigUpdate).mockResolvedValueOnce(payload);
    const res = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, any>).configUpdate.workload_inventory_settings).toEqual(payload);
  });

  it('omits workload settings when its resolver fails, preserving the heartbeat', async () => {
    const { buildWorkloadInventoryConfigUpdate } = await import('./helpers');
    vi.mocked(buildWorkloadInventoryConfigUpdate).mockRejectedValueOnce(new Error('policy read failed'));
    const res = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, any>).configUpdate ?? {}).not.toHaveProperty('workload_inventory_settings');
  });

  it('includes monitoring_settings in configUpdate when the resolver succeeds', async () => {
    const { buildMonitoringConfigUpdate } = await import('./helpers');
    const settings = {
      check_interval_seconds: 60,
      watches: [
        {
          watch_type: 'process',
          name: 'agent-watch',
          alert_on_stop: true,
          alert_after_consecutive_failures: 2,
          auto_restart: true,
          max_restart_attempts: 3,
          restart_cooldown_seconds: 30,
        },
      ],
    };
    vi.mocked(buildMonitoringConfigUpdate).mockResolvedValueOnce(settings as any);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.monitoring_settings).toEqual(settings);
  });

  it('delivers an explicit empty watch set (the #2949 clear) rather than dropping it as falsy', async () => {
    // "No monitoring policy applies" resolves to `{ watches: [] }`. The
    // agent treats an ABSENT key as "no change", so this object must reach
    // the wire — a truthiness slip here would strand a deleted policy's
    // watches on the agent again.
    const { buildMonitoringConfigUpdate } = await import('./helpers');
    const cleared = { check_interval_seconds: 60, watches: [] };
    vi.mocked(buildMonitoringConfigUpdate).mockResolvedValueOnce(cleared as any);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.monitoring_settings).toEqual(cleared);
  });

  it('omits monitoring_settings when the resolver returns null (device vanished mid-resolution, #5677)', async () => {
    const { buildMonitoringConfigUpdate } = await import('./helpers');
    vi.mocked(buildMonitoringConfigUpdate).mockResolvedValueOnce(null);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate).not.toHaveProperty('monitoring_settings');
  });

  it('omits monitoring_settings when the resolver throws (no unintended revert)', async () => {
    const { buildMonitoringConfigUpdate } = await import('./helpers');
    vi.mocked(buildMonitoringConfigUpdate).mockRejectedValueOnce(new Error('boom'));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.monitoring_settings).toBeUndefined();
  });

  // Existing coverage only exercised the `false` default and the
  // resolver-throws fail-closed path; the successful opt-in delivery was
  // never asserted.
  it('delivers uacInterceptionEnabled: true when buildPamConfigUpdate resolves true', async () => {
    const { buildPamConfigUpdate } = await import('./helpers');
    vi.mocked(buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.uacInterceptionEnabled).toBe(true);
  });

  // #2930 — the post-commit policy context (helper, probe, event_log,
  // monitoring, pam, patch_source, warranty, time sync, OneDrive DB phase)
  // runs AFTER the org transaction has already committed and its claimed
  // commands are marked delivered. If the outer try/catch around it were
  // removed, a transaction setup/commit failure here (e.g. pool exhaustion
  // under #1105-style connection pressure) would escape as an unhandled
  // rejection and 500 the heartbeat — losing those already-delivered commands
  // for no benefit, since every field this block produces is re-resolved on
  // the next heartbeat anyway. This test pins the fail-safe: only the policy
  // context is made to reject (targeted by call order — since #8142 it is the
  // SECOND withDbAccessContext call per heartbeat: the org block, THIS ONE),
  // and the response must still be 200 with every policy config key omitted,
  // uacInterceptionEnabled and helperEnabled defaulted to false, and the
  // failure reported to Sentry.
  it('returns 200 and omits all policy config keys when the post-commit policy context itself fails to open', async () => {
    const { captureException } = await import('../../services/sentry');
    withDbAccessContextMock
      .mockImplementationOnce(orgDbAccessContextPassthrough) // the org block
      .mockImplementationOnce(async () => {
        throw new Error('policy context failed to open');
      }); // the post-commit policy context — the one under test

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.event_log_settings).toBeUndefined();
    expect(configUpdate?.monitoring_settings).toBeUndefined();
    expect(configUpdate?.patch_source_settings).toBeUndefined();
    expect(configUpdate?.onedrive_helper_settings).toBeUndefined();
    expect(body.uacInterceptionEnabled).toBe(false);
    expect(body.helperEnabled).toBe(false);
    expect(vi.mocked(captureException)).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
// #8616 — retain-state: a beat advertising retainStateProtocolVersion 1 gets
// `retainState` for features with no decision instead of a false/absent value;
// every other beat gets the legacy payload, byte for byte.
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — retainState emission (#8616)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(selectChainResolving([{
      id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host-1',
      osType: 'windows', osVersion: 'Windows 11', osBuild: null, architecture: 'amd64',
      agentVersion: '0.70.0', deviceRole: 'workstation', deviceRoleSource: 'auto',
      agentTokenHash: 'hash', tokenIssuedAt: new Date(),
    }]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    getActiveTrustKeysetMock.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const V1 = { retainStateProtocolVersion: 1 };

  async function beatRaw(securityCapabilities?: Record<string, unknown>) {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(securityCapabilities ? { ...minimalHeartbeatBody, securityCapabilities } : minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    return resp.text();
  }
  async function beat(securityCapabilities?: Record<string, unknown>) {
    return JSON.parse(await beatRaw(securityCapabilities)) as Record<string, unknown>;
  }
  /** Re-arm the authenticated device row for a second beat in the same test. */
  function rearmDevice() {
    selectMock.mockReturnValueOnce(selectChainResolving([{
      id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host-1',
      osType: 'windows', osVersion: 'Windows 11', osBuild: null, architecture: 'amd64',
      agentVersion: '0.70.0', deviceRole: 'workstation', deviceRoleSource: 'auto',
      agentTokenHash: 'hash', tokenIssuedAt: new Date(),
    }]));
  }

  it('returns the resolved device info switch and portal URL in the heartbeat', async () => {
    const helpers = await import('./helpers');
    const settings = {
      enabled: true, showOpenPortal: true, showDeviceInfo: false, showRequestSupport: true,
      portalUrl: 'https://portal.example.test',
    };
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce(settings);
    expect((await beat(V1)).helperSettings).toMatchObject(settings);
  });

  describe('Assist portal link default (customer portal, not the technician app)', () => {
    const NO_URL = { enabled: true, showOpenPortal: true, showDeviceInfo: true, showRequestSupport: true };
    function stubPortalEnv(appUrl: string) {
      vi.stubEnv('PUBLIC_PORTAL_URL', '');
      vi.stubEnv('DASHBOARD_URL', '');
      vi.stubEnv('PORTAL_BASE_PATH', '');
      vi.stubEnv('PUBLIC_APP_URL', appUrl);
    }

    it.each([undefined, V1])('a freshly resolved setting without a link sends the portal base (capabilities %o)', async (caps) => {
      stubPortalEnv('https://app.example.test');
      const helpers = await import('./helpers');
      vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ ...NO_URL });
      expect((await beat(caps)).helperSettings).toEqual({ ...NO_URL, portalUrl: 'https://app.example.test/portal' });
    });

    it('a cached setting without a link (cached before this default) sends the portal base', async () => {
      stubPortalEnv('https://app.example.test');
      const helpers = await import('./helpers');
      vi.mocked(helpers.readCachedHelperSettings).mockResolvedValueOnce({ ...NO_URL });
      const body = await beat(V1);
      expect(vi.mocked(helpers.buildHelperConfigUpdate)).not.toHaveBeenCalled();
      expect(body.helperSettings).toEqual({ ...NO_URL, portalUrl: 'https://app.example.test/portal' });
    });

    it('a policy-set link wins over the portal base', async () => {
      stubPortalEnv('https://app.example.test');
      const helpers = await import('./helpers');
      vi.mocked(helpers.readCachedHelperSettings).mockResolvedValueOnce({ ...NO_URL, portalUrl: 'https://support.example.test' });
      expect((await beat(V1)).helperSettings).toEqual({ ...NO_URL, portalUrl: 'https://support.example.test' });
    });

    it('a non-https portal base sends no link', async () => {
      stubPortalEnv('http://app.example.test');
      const helpers = await import('./helpers');
      vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ ...NO_URL });
      expect((await beat(V1)).helperSettings).toEqual(NO_URL);
    });
  });

  it('v1 beat + pam resolver throws: retainState has pam, no uacInterceptionEnabled key, Sentry still told', async () => {
    const helpers = await import('./helpers');
    const { captureException } = await import('../../services/sentry');
    vi.mocked(helpers.buildPamConfigUpdate).mockRejectedValueOnce(new Error('pam boom'));
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ enabled: true } as never);

    const body = await beat(V1);

    expect(body.retainState).toEqual(['pam']);
    expect('uacInterceptionEnabled' in body).toBe(false);
    expect(body.helperEnabled).toBe(true);
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(expect.objectContaining({ message: 'pam boom' }));
  });

  it('pam resolver throws: a beat without the capability, or with any value but 1, gets the legacy payload byte for byte', async () => {
    const helpers = await import('./helpers');
    const variants: Array<Record<string, unknown> | undefined> = [
      undefined,
      {},
      { retainStateProtocolVersion: 0 },
      { retainStateProtocolVersion: 2 },
      { retainStateProtocolVersion: '1' },
      { retainStateProtocolVersion: true },
      { retainStateProtocolVersion: -1 },
    ];
    const raws: string[] = [];
    for (const [i, caps] of variants.entries()) {
      if (i > 0) rearmDevice();
      vi.mocked(helpers.buildPamConfigUpdate).mockRejectedValueOnce(new Error('pam boom'));
      raws.push(await beatRaw(caps));
    }
    const legacy = JSON.parse(raws[0]!) as Record<string, unknown>;
    expect(legacy.uacInterceptionEnabled).toBe(false);
    expect(legacy.helperEnabled).toBe(false);
    expect('retainState' in legacy).toBe(false);
    for (const raw of raws) expect(raw).toBe(raws[0]);
  });

  it('kill switch off (HEARTBEAT_RETAIN_STATE_ENABLED=false) + v1 beat: legacy payload byte for byte', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildPamConfigUpdate).mockRejectedValueOnce(new Error('pam boom'));
    const legacyRaw = await beatRaw();

    vi.stubEnv('HEARTBEAT_RETAIN_STATE_ENABLED', 'false');
    rearmDevice();
    vi.mocked(helpers.buildPamConfigUpdate).mockRejectedValueOnce(new Error('pam boom'));
    const killedRaw = await beatRaw(V1);

    expect(killedRaw).toBe(legacyRaw);
    expect(JSON.parse(killedRaw).uacInterceptionEnabled).toBe(false);
  });

  it('device hierarchy missing mid-beat + v1: pam and helper retained, policy blocks still omitted', async () => {
    const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
    const helpers = await import('./helpers');
    vi.mocked(loadDeviceHierarchy).mockResolvedValueOnce(null as never);

    const body = await beat(V1);

    expect(body.retainState).toEqual(['pam', 'helper']);
    expect('uacInterceptionEnabled' in body).toBe(false);
    expect('helperEnabled' in body).toBe(false);
    expect('helperSettings' in body).toBe(false);
    expect(vi.mocked(helpers.buildPamConfigUpdate)).not.toHaveBeenCalled();
    const configUpdate = body.configUpdate as Record<string, unknown> | null;
    expect(configUpdate?.monitoring_settings).toBeUndefined();
    expect(configUpdate?.event_log_settings).toBeUndefined();
  });

  it('helper throws, pam decided true + v1: uacInterceptionEnabled:true sent, only helper retained', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildHelperConfigUpdate).mockRejectedValueOnce(new Error('helper boom'));
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });

    const body = await beat(V1);

    expect(body.uacInterceptionEnabled).toBe(true);
    expect(body.retainState).toEqual(['helper']);
    expect('helperEnabled' in body).toBe(false);
    expect('helperSettings' in body).toBe(false);
  });

  it('pam decided false (admin disabled) + v1: uacInterceptionEnabled:false sent explicitly, nothing retained', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: false });
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ enabled: false } as never);

    const body = await beat(V1);

    expect(body.uacInterceptionEnabled).toBe(false);
    expect(body.helperEnabled).toBe(false);
    expect('retainState' in body).toBe(false);
  });

  it('remote-access resolver throws: v1 retains remoteManagement, legacy keeps the absent key, Sentry is told', async () => {
    const { resolveRemoteAccessForDevice } = await import('../../services/remoteAccessPolicy');
    const helpers = await import('./helpers');
    const { captureException } = await import('../../services/sentry');
    vi.mocked(resolveRemoteAccessForDevice).mockRejectedValueOnce(new Error('remote boom'));
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ enabled: true } as never);
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });

    const v1 = await beat(V1);
    expect(v1.retainState).toEqual(['remoteManagement']);
    expect('manageRemoteManagement' in v1).toBe(false);
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(expect.objectContaining({ message: 'remote boom' }));

    rearmDevice();
    vi.mocked(resolveRemoteAccessForDevice).mockRejectedValueOnce(new Error('remote boom'));
    const legacy = await beat();
    expect('manageRemoteManagement' in legacy).toBe(false);
    expect('retainState' in legacy).toBe(false);
  });

  it('remote-access resolved:false (no effective config) + v1: remoteManagement retained even though the default is on; legacy still sends the default', async () => {
    const { resolveRemoteAccessForDevice } = await import('../../services/remoteAccessPolicy');
    const unresolved = { settings: { vncRelay: true }, policyName: null, policyId: null, resolved: false };
    vi.mocked(resolveRemoteAccessForDevice).mockResolvedValueOnce(unresolved as never);

    const v1 = await beat(V1);
    expect(v1.retainState).toEqual(expect.arrayContaining(['remoteManagement']));
    expect('manageRemoteManagement' in v1).toBe(false);

    rearmDevice();
    vi.mocked(resolveRemoteAccessForDevice).mockResolvedValueOnce(unresolved as never);
    const legacy = await beat();
    expect(legacy.manageRemoteManagement).toBe(true);
  });

  it('hierarchy load ERRORS + v1: pam and helper retained although the resolvers returned defaults, and their cache writes are skipped', async () => {
    const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
    const helpers = await import('./helpers');
    vi.mocked(loadDeviceHierarchy).mockRejectedValueOnce(new Error('hierarchy read failed'));
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: false });
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ enabled: false } as never);

    const body = await beat(V1);

    expect(body.retainState).toEqual(['pam', 'helper']);
    expect('uacInterceptionEnabled' in body).toBe(false);
    expect('helperEnabled' in body).toBe(false);
    // Decision 13 (approved override of the plan's OD13): no per-device Redis
    // write of a value read without the beat's own hierarchy.
    expect(vi.mocked(helpers.buildPamConfigUpdate))
      .toHaveBeenCalledWith('device-1', expect.objectContaining({ skipCacheWrite: true }));
    expect(vi.mocked(helpers.buildHelperConfigUpdate))
      .toHaveBeenCalledWith('device-1', 'org-1', expect.objectContaining({ skipCacheWrite: true }));
  });

  it('hierarchy load ERRORS, legacy beat: the resolver values are still delivered exactly as before', async () => {
    const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
    const helpers = await import('./helpers');
    vi.mocked(loadDeviceHierarchy).mockRejectedValueOnce(new Error('hierarchy read failed'));
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ enabled: true } as never);

    const body = await beat();

    expect(body.uacInterceptionEnabled).toBe(true);
    expect(body.helperEnabled).toBe(true);
    expect('retainState' in body).toBe(false);
  });

  it.each([true, false])('rechecks a cached disable with live issuances and revokes only with a loaded hierarchy (%s)', async loaded => {
    const helpers = await import('./helpers');
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'off');
    updateMock.mockReturnValue({ set: () => ({ where: () => whereResultWithReturning([{ id: 'device-1', hasAssistIssuances: true }]) }) });
    vi.mocked(helpers.readCachedHelperSettings).mockResolvedValueOnce({ enabled: false } as never);
    if (!loaded) {
      const { loadDeviceHierarchy } = await import('../../services/deviceHierarchy');
      vi.mocked(loadDeviceHierarchy).mockRejectedValueOnce(new Error('hierarchy unavailable'));
    }
    await beat(V1);
    expect(helpers.buildHelperConfigUpdate).toHaveBeenCalledWith('device-1', 'org-1', expect.objectContaining({
      skipCacheRead: true, revokeOnDisable: loaded,
    }));
  });

  it('loaded hierarchy: a cached enable remains a decision with live Assist issuances', async () => {
    updateMock.mockReturnValue({ set: () => ({ where: () => whereResultWithReturning([{ id: 'device-1', hasAssistIssuances: true }]) }) });
    const helpers = await import('./helpers');
    vi.mocked(helpers.readCachedHelperSettings).mockResolvedValueOnce({ enabled: true } as never);
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });

    const body = await beat(V1);

    expect(body.helperEnabled).toBe(true);
    expect(body.uacInterceptionEnabled).toBe(true);
    expect('retainState' in body).toBe(false);
    expect(vi.mocked(helpers.buildHelperConfigUpdate)).not.toHaveBeenCalled();
    expect(vi.mocked(helpers.buildPamConfigUpdate))
      .toHaveBeenCalledWith('device-1', expect.objectContaining({ skipCacheWrite: false }));
  });

  it('the policy context fails to open + v1: pam and helper retained instead of false', async () => {
    withDbAccessContextMock
      .mockImplementationOnce(orgDbAccessContextPassthrough)
      .mockImplementationOnce(async () => {
        throw new Error('policy context failed to open');
      });

    const body = await beat(V1);

    expect(body.retainState).toEqual(['pam', 'helper']);
    expect('uacInterceptionEnabled' in body).toBe(false);
    expect('helperEnabled' in body).toBe(false);
  });
});

// ---------------------------------------------------------------------
// #8053 / #8142 — the post-commit readers share ONE context. Since #8142 it
// is org-scoped (the org block's own dbContext), not a system context; the
// helper and policy-probe readers run first inside it, each behind its own
// savepoint where it may issue SQL.
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — shared post-commit policy context (#8053)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    callOrder.length = 0;
    orgDbContexts.length = 0;
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(selectChainResolving([{
      id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host-1',
      osType: 'windows', osVersion: 'Windows 11', osBuild: null, architecture: 'amd64',
      agentVersion: '0.70.0', deviceRole: 'workstation', deviceRoleSource: 'auto',
      agentTokenHash: 'hash', tokenIssuedAt: new Date(),
    }]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    getActiveTrustKeysetMock.mockResolvedValue([]);
  });

  async function beat() {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    return (await resp.json()) as Record<string, unknown>;
  }

  it('opens two system contexts and ONE org-scoped policy context per beat, carrying the agent partner (#8142)', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildHelperConfigUpdate).mockImplementationOnce(async () => {
      callOrder.push('helper:resolved');
      return { enabled: true } as never;
    });
    vi.mocked(helpers.buildPolicyProbeConfigUpdate).mockImplementationOnce(async () => {
      callOrder.push('policyProbe:resolved');
      return null;
    });
    vi.mocked(helpers.buildEventLogConfigUpdate).mockImplementationOnce(async () => {
      callOrder.push('eventLog:resolved');
      return undefined as never;
    });
    vi.mocked(helpers.loadOnedriveHelperConfigPlan).mockImplementationOnce(async () => {
      callOrder.push('onedrive:plan');
      return null;
    });
    vi.mocked(helpers.buildMonitoringConfigUpdate).mockImplementationOnce(async () => {
      callOrder.push('monitoring:resolved');
      return null;
    });

    const body = await beat();

    expect(body.helperEnabled).toBe(true);
    // update policy + topology flags only; no OneDrive or policy SYSTEM context any more.
    expect(withSystemDbAccessContextMock).toHaveBeenCalledTimes(2);
    expect(orgDbContexts).toHaveLength(2);
    expect(orgDbContexts[1]).toMatchObject({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'], accessiblePartnerIds: [], currentPartnerId: 'partner-1',
      // fillScopeIsCacheable refuses every per-org fill under a userId-bearing context.
      userId: null,
    });
    const policyOpened = callOrder.lastIndexOf('dbContext:opened');
    const order = ['helper:resolved', 'policyProbe:resolved', 'eventLog:resolved', 'onedrive:plan', 'monitoring:resolved']
      .map((e) => callOrder.indexOf(e));
    expect(order.every((i) => i > policyOpened)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[order.length - 1]).toBeLessThan(callOrder.lastIndexOf('dbContext:released'));
  });

  it('a helper-settings failure stays inside its savepoint: pam and policy configs still deliver', async () => {
    const helpers = await import('./helpers');
    const { captureException } = await import('../../services/sentry');
    vi.mocked(helpers.buildHelperConfigUpdate).mockRejectedValueOnce(new Error('helper read failed'));
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });
    vi.mocked(helpers.buildPatchSourceConfigUpdate).mockResolvedValueOnce({ exclusiveWindowsUpdate: true });

    const body = await beat();

    expect(body.helperEnabled).toBe(false);
    expect(body.uacInterceptionEnabled).toBe(true);
    expect((body.configUpdate as Record<string, unknown>).patch_source_settings).toEqual({ exclusiveWindowsUpdate: true });
    expect(vi.mocked(captureException)).toHaveBeenCalled();
  });

  it('a policy-probe failure stays inside its savepoint: helper and pam still deliver', async () => {
    const helpers = await import('./helpers');
    const { captureException } = await import('../../services/sentry');
    vi.mocked(helpers.buildPolicyProbeConfigUpdate).mockRejectedValueOnce(new Error('probe read failed'));
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ enabled: true } as never);
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });

    const body = await beat();

    expect(body.helperEnabled).toBe(true);
    expect(body.uacInterceptionEnabled).toBe(true);
    // A persistently failing probe read must reach Sentry, like its siblings.
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(expect.objectContaining({ message: 'probe read failed' }));
  });

  it('with a policy set, helper and the per-feature builders get it, and only the hierarchy/set, probe and topology savepoints open (#8142)', async () => {
    const helpers = await import('./helpers');
    const { loadDevicePolicySet } = await import('../../services/devicePolicySet');
    const set = { deviceId: 'device-1', hierarchy: { ...TEST_HIERARCHY }, candidates: [] };
    vi.mocked(loadDevicePolicySet).mockResolvedValueOnce(set as never);
    vi.mocked(helpers.buildPolicyProbeConfigUpdate).mockResolvedValueOnce(null);
    const { orgPolicyProbeCache } = await import('../../services/agentOrgSettingsCache');
    orgPolicyProbeCache.invalidate();
    callOrder.length = 0;

    await beat();

    for (const builder of [
      helpers.buildEventLogConfigUpdate, helpers.buildHardwareMonitoringConfigUpdate,
      helpers.buildMonitoringConfigUpdate, helpers.buildPamConfigUpdate,
      helpers.buildPatchSourceConfigUpdate, helpers.buildWarrantyConfigUpdate, helpers.buildTimeSyncConfigUpdate,
    ]) {
      expect(vi.mocked(builder)).toHaveBeenCalledWith('device-1', expect.objectContaining({ policySet: set, hierarchy: set.hierarchy }));
    }
    expect(vi.mocked(helpers.buildHelperConfigUpdate))
      .toHaveBeenCalledWith('device-1', 'org-1', expect.objectContaining({ policySet: set }));
    // No onedrive link in the set → no OneDrive DB phase at all.
    expect(helpers.loadOnedriveHelperConfigPlan).not.toHaveBeenCalled();
    // Hierarchy/set + two policy probe savepoints + topology. #4618's negative
    // containment lookup adds no savepoint, and the absent episode needs no block
    // build.
    expect(callOrder.filter((e) => e === 'savepoint')).toHaveLength(4);
  });

  it('with a policy set holding a OneDrive settings link, the OneDrive DB phase runs with the set, in a savepoint, before monitoring (#8142)', async () => {
    const helpers = await import('./helpers');
    const { loadDevicePolicySet } = await import('../../services/devicePolicySet');
    const set = {
      deviceId: 'device-1',
      hierarchy: { ...TEST_HIERARCHY },
      candidates: [{
        assignmentId: 'a-1', level: 'organization', targetId: 'org-1', priority: 0,
        roleFilter: null, osFilter: null, assignmentCreatedAt: new Date(0),
        policyId: 'p-1', policyName: 'OneDrive', policyOrgId: 'org-1', policyPartnerId: null, parentPolicyId: null,
        links: { onedrive_helper: { id: 'l-1', featureType: 'onedrive_helper', onedrive: { id: 'od-1' } } },
      }],
    };
    vi.mocked(loadDevicePolicySet).mockResolvedValueOnce(set as never);
    vi.mocked(helpers.loadOnedriveHelperConfigPlan).mockImplementationOnce(async () => {
      callOrder.push('onedrive:plan');
      return null;
    });
    vi.mocked(helpers.buildMonitoringConfigUpdate).mockImplementationOnce(async () => {
      callOrder.push('monitoring:resolved');
      return null;
    });
    callOrder.length = 0;

    await beat();

    expect(vi.mocked(helpers.loadOnedriveHelperConfigPlan))
      .toHaveBeenCalledWith('device-1', expect.objectContaining({ policySet: set }));
    const plan = callOrder.indexOf('onedrive:plan');
    expect(plan).toBeGreaterThan(callOrder.lastIndexOf('dbContext:opened'));
    expect(callOrder[plan - 1]).toBe('savepoint');
    expect(plan).toBeLessThan(callOrder.indexOf('monitoring:resolved'));
  });

  it('values read before a COMMIT failure are still delivered (read-only transaction) (#8142)', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildHelperConfigUpdate).mockResolvedValueOnce({ enabled: true } as never);
    vi.mocked(helpers.buildPamConfigUpdate).mockResolvedValueOnce({ uacInterceptionEnabled: true });
    vi.mocked(helpers.buildPatchSourceConfigUpdate).mockResolvedValueOnce({ exclusiveWindowsUpdate: true });
    withDbAccessContextMock
      .mockImplementationOnce(orgDbAccessContextPassthrough) // org block
      .mockImplementationOnce(async (_ctx: unknown, fn: () => Promise<unknown>) => {
        await fn();
        throw new Error('current transaction is aborted');
      });

    const body = await beat();

    // Every value was read successfully before a later statement aborted the
    // read-only transaction; delivering them is correct. (W01 kept only the
    // helper and probe; #8142 keeps every result, written as it is produced.)
    expect(body.helperEnabled).toBe(true);
    expect(body.uacInterceptionEnabled).toBe(true);
    expect((body.configUpdate as Record<string, unknown>).patch_source_settings).toEqual({ exclusiveWindowsUpdate: true });
  });
});

// ---------------------------------------------------------------------
// Org > General > Agent update policy: the heartbeat handler must gate the
// agent `upgradeTo` it hands back based on the org's resolved policy. Before
// this wiring the setting was stored but never consulted (agents ignored it).
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — org agent update policy gating', () => {
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
    architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: null,
    lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    runOutsideDbContextMock.mockClear();
    getActiveTrustKeysetMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  });

  async function postAgentHeartbeat() {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', agentVersion: '0.65.10', metrics: minimalHeartbeatBody.metrics }),
    });
  }

  it('manual policy → withholds agent upgradeTo even when a newer version exists', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1); // latest > reported
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'manual', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    const resp = await postAgentHeartbeat();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string | null };
    expect(body.upgradeTo).toBeFalsy();
  });

  it('auto policy with no maintenance window → offers agent upgradeTo when newer exists', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'auto', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    const resp = await postAgentHeartbeat();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string | null };
    expect(body.upgradeTo).toBe('0.66.0');
  });

  it('staged policy outside the maintenance window → withholds agent upgradeTo', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    // A window on a different UTC day than "now" guarantees we're outside it.
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const otherDay = days[(new Date().getUTCDay() + 3) % 7];
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'staged', maintenanceWindow: `${otherDay} 02:00-04:00` }, pins: { agent: null, watchdog: null } });
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    const resp = await postAgentHeartbeat();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string | null };
    expect(body.upgradeTo).toBeFalsy();
  });

  describe('withheld log', () => {
    const DAILY_WINDOW = '02:00-04:00';

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    // Posts one beat per entry and returns the upgrade policy lines they logged.
    // Each test uses its own org ids: the dedupe state lives as long as the module.
    async function policyLines(
      beats: Array<{ org: string; policy: 'auto' | 'staged' | 'manual'; window?: string; at?: string; agentId?: string }>,
    ): Promise<string[]> {
      const { getOrgAgentUpdateConfig } = await import('./helpers');
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ['Date'] });
      for (const { org, policy, window = null, at = '2026-06-14T12:00:00Z', agentId = 'agent-1' } of beats) {
        vi.setSystemTime(new Date(at));
        vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy, maintenanceWindow: window }, pins: { agent: null, watchdog: null } });
        selectMock.mockReturnValueOnce(selectChainResolving([{ ...deviceRow, orgId: org }]));
        selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
        const resp = await buildApp({ orgId: org, agentId }).request('/agents/device-1/heartbeat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'agent', agentVersion: '0.65.10', metrics: minimalHeartbeatBody.metrics }),
        });
        expect(resp.status).toBe(200);
      }
      return log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('auto-upgrade'));
    }

    it('logs once for repeated heartbeats of several devices in one org', async () => {
      const beat = { org: 'org-log-repeat', policy: 'manual' as const };
      expect(await policyLines([beat, { ...beat, agentId: 'agent-2' }, beat])).toEqual([
        '[agents] auto-upgrade withheld for org org-log-repeat by org update policy (manual-approval)',
      ]);
    });

    it('logs again when the reason changes', async () => {
      const org = 'org-log-reason';
      const outside = { org, policy: 'staged' as const, window: DAILY_WINDOW };
      expect(await policyLines([{ org, policy: 'manual' }, outside, outside])).toEqual([
        `[agents] auto-upgrade withheld for org ${org} by org update policy (manual-approval)`,
        `[agents] auto-upgrade withheld for org ${org} by org update policy (outside-maintenance-window)`,
      ]);
    });

    it('logs the return to allowed once, and the next withhold again', async () => {
      const org = 'org-log-return';
      const beat = { org, policy: 'staged' as const, window: DAILY_WINDOW };
      const inside = { ...beat, at: '2026-06-14T03:00:00Z' };
      const withheld = `[agents] auto-upgrade withheld for org ${org} by org update policy (outside-maintenance-window)`;
      expect(await policyLines([beat, inside, inside, beat])).toEqual([
        withheld,
        `[agents] auto-upgrade no longer withheld for org ${org} by org update policy`,
        withheld,
      ]);
    });

    it('keeps two orgs apart', async () => {
      const a = { org: 'org-log-a', policy: 'manual' as const };
      const b = { org: 'org-log-b', policy: 'manual' as const };
      expect(await policyLines([a, b, a, b])).toHaveLength(2);
    });

    it('logs nothing for an org that was always allowed', async () => {
      const beat = { org: 'org-log-allowed', policy: 'staged' as const };
      expect(await policyLines([beat, beat])).toEqual([]);
    });
  });

  // #2125 — the update policy is a control-plane safety setting. If the lookup
  // throws the handler cannot prove auto-upgrades are allowed, so it must FAIL
  // CLOSED and withhold the version-to-version agent upgradeTo (a fail-open here
  // would silently bypass Manual mode / a maintenance window on a DB hiccup).
  it('fails closed (withholds upgrade) when the policy lookup throws', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    const { captureException } = await import('../../services/sentry');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(getOrgAgentUpdateConfig).mockRejectedValueOnce(new Error('db down'));
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    const resp = await postAgentHeartbeat();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string | null };
    expect(body.upgradeTo).toBeFalsy();
    // A fleet-wide upgrade freeze must be loud: the lookup failure is reported
    // to Sentry, not just logged (#2125).
    expect(vi.mocked(captureException)).toHaveBeenCalled();
  });

  // #2123 + #1105 — the effective-policy lookup reads the parent partners row,
  // which the org-scoped RLS context (accessiblePartnerIds: []) cannot see, so
  // it MUST run in a system context that opens AND closes BEFORE the org
  // transaction opens (never holding two pooled connections at once). Without
  // this ordering assertion, a regression that moved the lookup back inside the
  // org block — reintroducing both the RLS bug and the #1105 hazard — would
  // pass every other test in this file.
  it('resolves the update policy in a system context that closes before the org context opens', async () => {
    const { getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'auto', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    callOrder.length = 0;

    const resp = await postAgentHeartbeat();
    expect(resp.status).toBe(200);

    // First system context = the update-policy lookup; it must enter and exit
    // before the org context opens. (A later system context is the post-block
    // policy-probe read — that one legitimately runs after dbContext:released.)
    const enter = callOrder.indexOf('systemCtx:enter');
    const exit = callOrder.indexOf('systemCtx:exit');
    const opened = callOrder.indexOf('dbContext:opened');
    expect(enter).toBeGreaterThanOrEqual(0);
    expect(opened).toBeGreaterThanOrEqual(0);
    expect(enter).toBeLessThan(exit);
    expect(exit).toBeLessThan(opened);
  });

  // A dev-push build (dev-*) must never be auto-upgraded back to a release,
  // regardless of policy. This pins the precedence of the dev-build short
  // circuit relative to the `updateGateAllows` branch (heartbeat.ts:508-511).
  it('dev- agent build is never upgraded even under auto policy', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'auto', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', agentVersion: 'dev-local', metrics: minimalHeartbeatBody.metrics }),
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as { upgradeTo?: string | null };
    expect(body.upgradeTo).toBeFalsy();
  });
});

// ---------------------------------------------------------------------
// The same gate also governs the helper and watchdog upgrade channels, and
// must NOT block bootstrap (first-install of a component a device is missing).
// These channels live in separate `if` blocks from the agent upgrade, so they
// get their own coverage — without it a refactor could silently drop the gate
// from one channel (re-introducing the bug this PR fixes) or, conversely,
// start gating bootstrap (stranding devices that never receive a component).
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — helper/watchdog upgrade gating', () => {
  // Device already running a (non-dev) watchdog, so the watchdog path takes the
  // gated version-to-version branch rather than the ungated bootstrap branch.
  const deviceWithWatchdog = {
    id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
    architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: '0.65.0',
    lastSeenAt: new Date(), mainAgentSilentSince: null,
  };
  // Fresh device missing both helper and watchdog — both take the bootstrap
  // branch, which must fire regardless of policy.
  const deviceNeedingBootstrap = {
    id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows',
    architecture: 'amd64', agentVersion: '0.65.10', watchdogVersion: null,
    lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    runOutsideDbContextMock.mockClear();
    getActiveTrustKeysetMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  });

  // Reports an installed helperVersion so the helper path takes the gated
  // version-to-version branch (not the ungated `!data.helperVersion` bootstrap).
  async function postWithInstalledComponents(deviceRow: typeof deviceWithWatchdog) {
    const { compareAgentVersions } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1); // latest > reported, all components
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'agent', agentVersion: '0.65.10', helperVersion: '0.65.0',
        metrics: minimalHeartbeatBody.metrics,
      }),
    });
  }

  it('manual policy → withholds helper and watchdog version-to-version upgrades', async () => {
    const { getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'manual', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });

    const resp = await postWithInstalledComponents(deviceWithWatchdog);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { helperUpgradeTo?: string | null; watchdogUpgradeTo?: string | null };
    expect(body.helperUpgradeTo).toBeFalsy();
    expect(body.watchdogUpgradeTo).toBeFalsy();
  });

  it('auto policy → offers helper and watchdog version-to-version upgrades', async () => {
    const { getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'auto', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });

    const resp = await postWithInstalledComponents(deviceWithWatchdog);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { helperUpgradeTo?: string | null; watchdogUpgradeTo?: string | null };
    expect(body.helperUpgradeTo).toBe('0.66.0');
    expect(body.watchdogUpgradeTo).toBe('0.66.0');
  });

  it('manual policy → STILL bootstraps a missing helper and watchdog (bootstrap is ungated)', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'manual', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    selectMock.mockReturnValueOnce(selectChainResolving([deviceNeedingBootstrap]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    // No helperVersion in the body → helper bootstrap branch; watchdogVersion
    // null on the device → watchdog bootstrap branch. Both must fire under manual.
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', agentVersion: '0.65.10', metrics: minimalHeartbeatBody.metrics }),
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as {
      upgradeTo?: string | null; helperUpgradeTo?: string | null; watchdogUpgradeTo?: string | null;
    };
    expect(body.upgradeTo).toBeFalsy(); // agent version-to-version IS gated → withheld
    expect(body.helperUpgradeTo).toBe('0.66.0'); // bootstrap → offered despite manual
    expect(body.watchdogUpgradeTo).toBe('0.66.0'); // bootstrap → offered despite manual
  });

  // #13141 — agents before the fix kept reporting a deleted helper's last
  // version (read from status files that outlive the install) while also
  // reporting helperInstallIssue 'awaiting_server_offer'. The issue code means
  // no helper is installed, so it takes the ungated bootstrap branch, including
  // when the stale version already equals the latest.
  async function postStaleHelperVersion(helperInstallIssue?: string) {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(0); // stale version == latest
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'manual', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    selectMock.mockReturnValueOnce(selectChainResolving([deviceWithWatchdog]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'agent', agentVersion: '0.65.10', helperVersion: '0.66.0',
        ...(helperInstallIssue ? { helperInstallIssue } : {}),
        metrics: minimalHeartbeatBody.metrics,
      }),
    });
  }

  it('awaiting_server_offer with a stale helperVersion → bootstraps the helper under manual policy', async () => {
    const resp = await postStaleHelperVersion('awaiting_server_offer');
    expect(resp.status).toBe(200);
    const body = await resp.json() as { helperUpgradeTo?: string | null };
    expect(body.helperUpgradeTo).toBe('0.66.0');
  });

  it('a reported helperVersion with no install issue → no helper offer at the same version', async () => {
    const resp = await postStaleHelperVersion();
    expect(resp.status).toBe(200);
    const body = await resp.json() as { helperUpgradeTo?: string | null };
    expect(body.helperUpgradeTo).toBeFalsy();
  });

  it('a different install issue does not trigger the bootstrap offer', async () => {
    const resp = await postStaleHelperVersion('crash_loop');
    expect(resp.status).toBe(200);
    const body = await resp.json() as { helperUpgradeTo?: string | null };
    expect(body.helperUpgradeTo).toBeFalsy();
  });

  // #2125 — a policy lookup failure must fail closed on the helper and watchdog
  // version-to-version channels too, not just the main agent channel.
  it('policy lookup failure → withholds helper and watchdog version-to-version upgrades (fail closed)', async () => {
    const { getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(getOrgAgentUpdateConfig).mockRejectedValueOnce(new Error('db down'));

    const resp = await postWithInstalledComponents(deviceWithWatchdog);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { helperUpgradeTo?: string | null; watchdogUpgradeTo?: string | null };
    expect(body.helperUpgradeTo).toBeFalsy();
    expect(body.watchdogUpgradeTo).toBeFalsy();
  });

  // Fail-closed must not strand fresh devices on the UNPINNABLE helper channel:
  // a missing helper still bootstraps even when the policy lookup throws. The
  // WATCHDOG channel is pinnable (#2124), so its bootstrap is withheld until the
  // pins resolve — see the next test for why.
  it('policy lookup failure → STILL bootstraps a missing helper (unpinnable channel)', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(getOrgAgentUpdateConfig).mockRejectedValueOnce(new Error('db down'));
    selectMock.mockReturnValueOnce(selectChainResolving([deviceNeedingBootstrap]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', agentVersion: '0.65.10', metrics: minimalHeartbeatBody.metrics }),
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as {
      upgradeTo?: string | null; helperUpgradeTo?: string | null; watchdogUpgradeTo?: string | null;
    };
    expect(body.upgradeTo).toBeFalsy(); // agent version-to-version gated → withheld
    expect(body.helperUpgradeTo).toBe('0.66.0'); // bootstrap → offered despite lookup failure
  });

  // #2124 — the WATCHDOG bootstrap IS withheld when the version-pin lookup fails.
  // The upgrade channel is upgrade-only (`cmp > 0`), so it can never walk back a
  // wrong-version bootstrap: if the org pinned an OLDER known-good watchdog and
  // we bootstrap global latest because we couldn't read the pin, the device is
  // permanently stranded above the pin. Fail closed and self-heal next heartbeat.
  it('policy lookup failure → WITHHOLDS the missing-watchdog bootstrap (pin unresolved, fail closed)', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(1);
    vi.mocked(getOrgAgentUpdateConfig).mockRejectedValueOnce(new Error('db down'));
    selectMock.mockReturnValueOnce(selectChainResolving([deviceNeedingBootstrap]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', agentVersion: '0.65.10', metrics: minimalHeartbeatBody.metrics }),
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as { watchdogUpgradeTo?: string | null };
    expect(body.watchdogUpgradeTo).toBeFalsy(); // withheld: pin could not be confirmed
  });
});

// ---------------------------------------------------------------------
// #1802 — main agent reports the installed watchdog version in its normal
// heartbeat so devices.watchdog_version stays fresh after the watchdog
// recovers (it was previously written only from FAILOVER heartbeats).
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — watchdogVersion telemetry (#1802)', () => {
  // device.watchdogVersion is intentionally STALE here ('0.65.0') to model a
  // watchdog that was swapped to 0.66.0 and recovered to monitoring, so the old
  // failover-only telemetry never updated the column.
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host',
    osType: 'windows', architecture: 'amd64', agentVersion: '0.66.0',
    watchdogVersion: '0.65.0', deviceRoleSource: 'auto',
    lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  const realishCompare = (a: string, b: string) => (a === b ? 0 : a > b ? 1 : -1);

  function arrange(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function post(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', metrics: minimalHeartbeatBody.metrics, ...body }),
    });
  }

  it('persists the watchdogVersion the main agent reports to the device row', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0', watchdogVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.watchdogVersion).toBe('0.66.0');
  });

  it('leaves the stored watchdogVersion untouched when an old agent omits it', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).not.toHaveProperty('watchdogVersion');
  });

  it('uses the reported version (not the stale column) to suppress redundant re-sends', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'auto', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    vi.mocked(compareAgentVersions).mockImplementation(realishCompare);

    // Stale column is '0.65.0' (would trigger an upgrade); the agent now reports
    // the current '0.66.0', which must NOT.
    const resp = await post({ agentVersion: '0.66.0', watchdogVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    const body = await resp.json() as { watchdogUpgradeTo?: string | null };
    expect(body.watchdogUpgradeTo).toBeFalsy();
  });

  it('still upgrades when the reported watchdogVersion is genuinely behind latest', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig } = await import('./helpers');
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'auto', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    vi.mocked(compareAgentVersions).mockImplementation(realishCompare);

    const resp = await post({ agentVersion: '0.66.0', watchdogVersion: '0.65.0' });

    expect(resp.status).toBe(200);
    const body = await resp.json() as { watchdogUpgradeTo?: string | null };
    expect(body.watchdogUpgradeTo).toBe('0.66.0');
  });
});

describe('POST /agents/:id/heartbeat — dynamic device group re-evaluation enqueue (#4630)', () => {
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'old-host',
    osType: 'windows', osVersion: '10.0.19045', osBuild: '19045',
    architecture: 'amd64', agentVersion: '0.66.0', deviceRole: 'workstation',
    deviceRoleSource: 'auto', lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  function arrange(row: Record<string, unknown> = deviceRow) {
    vi.clearAllMocks();
    requestDeviceGroupReevaluationMock.mockResolvedValue('job-1');
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([row]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function post(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', metrics: minimalHeartbeatBody.metrics, ...body }),
    });
  }

  it('enqueues a device.updated re-evaluation with the changed filterable fields', async () => {
    arrange();

    const resp = await post({ agentVersion: '0.66.0', hostname: 'new-host' });

    expect(resp.status).toBe(200);
    expect(requestDeviceGroupReevaluationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        orgId: 'org-1',
        eventType: 'device.updated',
        changedFields: ['hostname'],
      }),
    );
  });

  it('reports every changed filterable field at once', async () => {
    arrange();

    const resp = await post({
      agentVersion: '0.66.0',
      hostname: 'new-host',
      osVersion: '10.0.22631',
      osBuild: '22631',
      // 'nas' is a non-privileged flip target (unlike 'server' below), so it
      // still auto-applies and this test can keep exercising the general
      // changedFields plumbing.
      deviceRole: 'nas',
    });

    expect(resp.status).toBe(200);
    const request = requestDeviceGroupReevaluationMock.mock.calls[0]?.[0];
    expect(request?.changedFields).toEqual(
      expect.arrayContaining(['hostname', 'osVersion', 'osBuild', 'deviceRole']),
    );
  });

  it('does not auto-apply or re-evaluate on an agent-reported flip into a privileged role, and audit-logs the claim', async () => {
    arrange();

    const resp = await post({ agentVersion: '0.66.0', deviceRole: 'server' });

    expect(resp.status).toBe(200);
    // deviceRole is not in the update set, so it is excluded from the
    // filterable-change list and never reaches dynamic-group re-evaluation.
    expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
    // The claim is recorded through the refusal aggregator, once per change
    // (rows: heartbeat.deviceRole.test.ts), not written on every beat.
    const { writeAuditEvent } = await import('../../services/auditEvents');
    expect(vi.mocked(writeAuditEvent)).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'device.role.self_reported_privileged_flip_blocked' }),
    );
  });

  it('does not enqueue when no filterable field changes (steady-state heartbeat)', async () => {
    arrange();

    const resp = await post({ agentVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
  });

  it('does not enqueue when the agent re-reports its unchanged auto deviceRole (real steady state)', async () => {
    // The Go agent sends deviceRole on EVERY heartbeat (heartbeat.go
    // sendHeartbeat), and deviceRoleSource defaults to 'auto' fleet-wide, so a
    // body that omits deviceRole is not the steady state — this is.
    arrange();

    const resp = await post({
      agentVersion: '0.66.0',
      hostname: 'old-host',
      osVersion: '10.0.19045',
      osBuild: '19045',
      deviceRole: 'workstation',
    });

    expect(resp.status).toBe(200);
    expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
  });

  it('does not enqueue for a non-filterable-only change (agentServerUrl)', async () => {
    arrange();

    const resp = await post({ agentVersion: '0.66.0', serverUrl: 'https://api.example.com' });

    expect(resp.status).toBe(200);
    expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
  });

  it('requests a status re-evaluation from the status read under the row lock', async () => {
    arrange({ ...deviceRow, status: 'offline' });

    const resp = await post({ agentVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    expect(requestStatusTransitionReevaluationMock).toHaveBeenCalledTimes(1);
    expect(requestStatusTransitionReevaluationMock).toHaveBeenCalledWith({
      deviceId: 'device-1', orgId: 'org-1', from: 'offline', to: 'online',
    });
  });

  it('hands an online device\'s beat to the helper as online -> online (which requests nothing)', async () => {
    arrange({ ...deviceRow, status: 'online' });

    const resp = await post({ agentVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    expect(requestStatusTransitionReevaluationMock).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'online', to: 'online' }),
    );
  });

  it('answers without waiting on the enqueue — a stalled Redis must not hold the transaction', async () => {
    // The whole point of the queue is that no Redis round trip happens while
    // this request's Postgres transaction is open. A never-settling enqueue
    // proves the call site is `void`-ed rather than awaited: if the route ever
    // regains an `await`, this test hangs to its timeout instead of passing.
    arrange();
    requestDeviceGroupReevaluationMock.mockReturnValue(new Promise(() => {}));

    const resp = await post({ agentVersion: '0.66.0', hostname: 'new-host' });

    expect(resp.status).toBe(200);
    expect(requestDeviceGroupReevaluationMock).toHaveBeenCalled();
  });
});

describe('POST /agents/:id/heartbeat — backupVersion telemetry', () => {
  // Mirrors the watchdogVersion telemetry suite above (#1802): breeze-backup
  // is a separate agent-shipped component, so devices.backup_version is kept
  // fresh from the same heartbeat field, with no server-driven upgrade path
  // (unlike watchdog, there is no backupUpgradeTo in the response).
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host',
    osType: 'windows', architecture: 'amd64', agentVersion: '0.66.0',
    backupVersion: '0.65.0', deviceRoleSource: 'auto',
    lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  function arrange(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function post(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', metrics: minimalHeartbeatBody.metrics, ...body }),
    });
  }

  it('persists the backupVersion the agent reports to the device row', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0', backupVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.backupVersion).toBe('0.66.0');
  });

  it('leaves the stored backupVersion untouched when the agent omits it (old agent, or breeze-backup not installed)', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).not.toHaveProperty('backupVersion');
  });
});

describe('POST /agents/:id/heartbeat — helperVersion persistence (#6751)', () => {
  // The agent reports the installed Breeze Assist helper version so the server
  // can compute helperUpgradeTo. Until #6751 it was used for that and dropped,
  // so a helper stuck behind the promoted release was invisible in the portal.
  // Unlike watchdog/backup it is also a filter field, so it is written only on
  // change: an unconditional write would make every heartbeat look like a
  // filterable change and enqueue a dynamic-group re-evaluation (#4630).
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host',
    osType: 'windows', architecture: 'amd64', agentVersion: '0.66.0',
    helperVersion: '0.65.0', deviceRoleSource: 'auto',
    lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  function arrange(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    requestDeviceGroupReevaluationMock.mockResolvedValue('job-1');
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function post(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', metrics: minimalHeartbeatBody.metrics, ...body }),
    });
  }

  it('persists a changed helperVersion and enqueues a dynamic-group re-evaluation for it', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0', helperVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.helperVersion).toBe('0.66.0');
    expect(requestDeviceGroupReevaluationMock).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'device-1', changedFields: ['helperVersion'] }),
    );
  });

  it('reports helperVersion alongside other filterable fields changed in the same heartbeat', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0', helperVersion: '0.66.0', hostname: 'new-host' });

    expect(resp.status).toBe(200);
    const request = requestDeviceGroupReevaluationMock.mock.calls[0]?.[0];
    expect(request?.changedFields).toEqual(expect.arrayContaining(['hostname', 'helperVersion']));
  });

  it('does not rewrite or re-evaluate when the agent re-reports the stored helperVersion (steady state)', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0', helperVersion: '0.65.0' });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).not.toHaveProperty('helperVersion');
    expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
  });

  it('leaves the stored helperVersion untouched when the agent omits it (old agent, or helper not installed)', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);

    const resp = await post({ agentVersion: '0.66.0' });

    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg).not.toHaveProperty('helperVersion');
  });
});

describe('POST /agents/:id/heartbeat — rollback component inventory', () => {
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host',
    osType: 'windows', architecture: 'amd64', agentVersion: '0.66.0',
    deviceRoleSource: 'auto', lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  function arrange(setSpy: ReturnType<typeof vi.fn>) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function post(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', metrics: minimalHeartbeatBody.metrics, ...body }),
    });
  }

  it('persists the complete claimed inventory', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);
    const inventory = { agent: '0.66.0', helper: '0.66.0', 'user-helper': '0.66.0' };
    const resp = await post({
      agentVersion: '0.66.0',
      securityCapabilities: { rollbackProtocolVersion: 1 },
      rollbackComponentVersions: inventory,
    });
    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.rollbackComponentVersions).toEqual(inventory);
  });

  it('clears stale inventory when a protocol-v1 agent cannot prove completeness', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    arrange(setSpy);
    const resp = await post({
      agentVersion: '0.66.0',
      securityCapabilities: { rollbackProtocolVersion: 1 },
    });
    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.rollbackComponentVersions).toBeNull();
  });
});

// ---------------------------------------------------------------------
// #2288 — active control-plane URL persistence
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — active server URL telemetry (#2288)', () => {
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host',
    osType: 'windows', architecture: 'amd64', agentVersion: '0.66.0',
    deviceRoleSource: 'auto', lastSeenAt: new Date(), mainAgentSilentSince: null,
  };

  let capturedDeviceUpdate: Record<string, unknown>;

  function arrange() {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({
      set: vi.fn((values: Record<string, unknown>) => {
        capturedDeviceUpdate = values;
        return { where: vi.fn(() => whereResultWithReturning()) };
      }),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function postHeartbeat(body: Record<string, unknown>) {
    arrange();
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('persists a valid serverUrl to devices.agent_server_url', async () => {
    await postHeartbeat({ ...minimalHeartbeatBody, serverUrl: 'https://old.example.com' });
    expect(capturedDeviceUpdate.agentServerUrl).toBe('https://old.example.com');
  });

  it('ignores a malformed serverUrl instead of failing the heartbeat', async () => {
    const res = await postHeartbeat({ ...minimalHeartbeatBody, serverUrl: 'not a url' });
    expect(res.status).toBe(200);
    expect(capturedDeviceUpdate.agentServerUrl).toBeUndefined();
  });

  it('drops parseable-but-non-http(s) serverUrl schemes (value is echoed into the web UI)', async () => {
    const res = await postHeartbeat({ ...minimalHeartbeatBody, serverUrl: 'javascript:alert(1)' });
    expect(res.status).toBe(200);
    expect(capturedDeviceUpdate.agentServerUrl).toBeUndefined();
  });

  it('leaves stored value untouched when serverUrl absent (old agent)', async () => {
    await postHeartbeat(minimalHeartbeatBody);
    expect(Object.hasOwn(capturedDeviceUpdate, 'agentServerUrl')).toBe(false);
  });
});

// ---------------------------------------------------------------------
// #1387 — orthogonal virtualization attribute persistence
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — virtualization attribute (#1387)', () => {
  function arrange(deviceOverrides: Record<string, unknown> = {}) {
    vi.clearAllMocks();
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'windows',
          osVersion: 'Microsoft Windows 11 Pro',
          osBuild: null,
          architecture: 'amd64',
          agentVersion: '0.65.10',
          deviceRole: 'workstation',
          deviceRoleSource: 'auto',
          isVirtual: false,
          virtualizationPlatform: null,
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
          ...deviceOverrides,
        },
      ]),
    );
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
    return setSpy;
  }

  async function beat(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...body }),
    });
  }

  it('persists isVirtual=true + platform when the agent reports a hypervisor', async () => {
    const setSpy = arrange();
    const resp = await beat({ isVirtual: true, virtualizationPlatform: 'vmware' });
    expect(resp.status).toBe(200);
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.isVirtual).toBe(true);
    expect(updateArg.virtualizationPlatform).toBe('vmware');
  });

  it('clears the platform to NULL when the agent reports isVirtual=false', async () => {
    const setSpy = arrange({ isVirtual: true, virtualizationPlatform: 'hyperv' });
    await beat({ isVirtual: false });
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.isVirtual).toBe(false);
    expect(updateArg.virtualizationPlatform).toBeNull();
  });

  it('clears the platform to NULL when isVirtual=true but no platform is identified', async () => {
    const setSpy = arrange();
    await beat({ isVirtual: true });
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.isVirtual).toBe(true);
    expect(updateArg.virtualizationPlatform).toBeNull();
  });

  it('leaves stored virtualization untouched when an old agent omits the field', async () => {
    const setSpy = arrange({ isVirtual: true, virtualizationPlatform: 'vmware' });
    await beat({}); // no isVirtual in payload (also covers the agent's not-yet-classified startup window, where IsVirtual is nil)
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(updateArg.isVirtual).toBeUndefined();
    expect(updateArg.virtualizationPlatform).toBeUndefined();
  });

  it('persists virtualization independently of deviceRoleSource (admin-pinned role still updates the axis)', async () => {
    // A VDI box with an operator-pinned role (deviceRoleSource='manual') must
    // still have its orthogonal virtualization axis updated — the two are
    // independent. Guards against a future refactor folding both under the
    // deviceRole 'auto' gate.
    const setSpy = arrange({ deviceRoleSource: 'manual', deviceRole: 'server' });
    await beat({ deviceRole: 'workstation', isVirtual: true, virtualizationPlatform: 'vmware' });
    const updateArg = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    // Role NOT updated (source is manual)...
    expect(updateArg.deviceRole).toBeUndefined();
    // ...but virtualization IS.
    expect(updateArg.isVirtual).toBe(true);
    expect(updateArg.virtualizationPlatform).toBe('vmware');
  });

  // NOTE: schema-level coercion (e.g. an unrecognized platform string being
  // dropped to undefined by .catch) is asserted against the real schema in
  // schemas.test.ts — this route test mocks zValidator out, so the handler
  // here only ever sees already-validated `data`.
});

// ---------------------------------------------------------------------
// #2124 — version-pin threading: the AGENT branch must receive the agent
// pin and the WATCHDOG branch the watchdog pin. Kept at the end of the file
// because these tests set resolvePinnedUpgradeTarget's implementation, which
// vi.clearAllMocks() does NOT restore — a swap-guard regression that would
// otherwise pass the whole suite (both branches call the same resolver).
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — version-pin threading (#2124)', () => {
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host',
    osType: 'windows', architecture: 'amd64', agentVersion: '0.66.0',
    watchdogVersion: '0.65.0', deviceRoleSource: 'auto',
    lastSeenAt: new Date(), mainAgentSilentSince: null,
  };
  const realishCompare = (a: string, b: string) => (a === b ? 0 : a > b ? 1 : -1);

  function arrange() {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([{ version: '0.66.0' }]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function post(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', metrics: minimalHeartbeatBody.metrics, ...body }),
    });
  }

  it('threads the agent pin to the agent resolve and the watchdog pin to the watchdog resolve (no cross-wiring)', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig, resolvePinnedUpgradeTarget } = await import('./helpers');
    arrange();
    vi.mocked(compareAgentVersions).mockImplementation(realishCompare);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({
      settings: { policy: 'auto', maintenanceWindow: null },
      pins: { agent: '0.90.0', watchdog: '0.91.0' },
    });
    vi.mocked(resolvePinnedUpgradeTarget).mockImplementation(
      async ({ component }: { component: string }) => (component === 'agent' ? '0.90.0' : '0.91.0'),
    );

    const resp = await post({ agentVersion: '0.66.0', watchdogVersion: '0.65.0' });
    expect(resp.status).toBe(200);

    const calls = vi.mocked(resolvePinnedUpgradeTarget).mock.calls.map((c) => c[0] as any);
    const agentCall = calls.find((a) => a.component === 'agent');
    const watchdogCall = calls.find((a) => a.component === 'watchdog');
    const helperCall = calls.find((a) => a.component === 'helper');

    // The helper component is requested too, unpinned.
    expect(helperCall).toMatchObject({ component: 'helper', pin: null });
    // Each branch gets ITS OWN pin + the device's real platform/arch.
    expect(agentCall).toMatchObject({ component: 'agent', pin: '0.90.0', platform: 'windows', architecture: 'amd64' });
    expect(watchdogCall).toMatchObject({ component: 'watchdog', pin: '0.91.0', platform: 'windows', architecture: 'amd64' });
    // Regression guard: a swapped wiring would pass the version comparisons but
    // hand the agent branch the watchdog pin (and vice-versa).
    expect(agentCall?.pin).not.toBe('0.91.0');
    expect(watchdogCall?.pin).not.toBe('0.90.0');
  });

  it('fails closed: a null pinned target on the watchdog branch withholds watchdogUpgradeTo', async () => {
    const { compareAgentVersions, getOrgAgentUpdateConfig, resolvePinnedUpgradeTarget } = await import('./helpers');
    arrange();
    vi.mocked(compareAgentVersions).mockImplementation(realishCompare);
    vi.mocked(getOrgAgentUpdateConfig).mockResolvedValue({
      settings: { policy: 'auto', maintenanceWindow: null },
      pins: { agent: null, watchdog: '0.91.0' },
    });
    // The pinned watchdog version has no build for this platform/arch → the
    // resolver fails closed to null, so no watchdog upgrade is offered even
    // though the reported 0.65.0 is behind.
    vi.mocked(resolvePinnedUpgradeTarget).mockImplementation(
      async ({ component }: { component: string }) => (component === 'watchdog' ? null : '0.66.0'),
    );

    const resp = await post({ agentVersion: '0.66.0', watchdogVersion: '0.65.0' });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { watchdogUpgradeTo?: string | null };
    expect(body.watchdogUpgradeTo).toBeFalsy();
  });
});

// Regression coverage for #2230 — see the updateDeviceStatus() doc comment in
// routes/agentWs.ts for the full incident writeup. The REST heartbeat is the
// polling counterpart: agentAuthMiddleware 403s terminal-status devices up
// front, but a decommission landing mid-request must not be flipped back to
// 'online' by the devices write at the end of the handler.
describe('POST /agents/:id/heartbeat — terminal-status guard (#2230)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    runOutsideDbContextMock.mockClear();
    getActiveTrustKeysetMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
  });

  it('the devices status write excludes decommissioned/quarantined rows', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host',
          osType: 'windows',
          architecture: 'amd64',
          agentVersion: '0.65.15',
          deviceRoleSource: 'auto',
          mainAgentSilentSince: null,
        },
      ]),
    );
    // Guarded write matches 0 rows (device is terminal-status) → `.returning()`
    // yields an empty array, which must suppress the state-transition audit.
    const whereSpy = vi.fn(() => whereResultWithReturning([]));
    const setSpy = vi.fn(() => ({ where: whereSpy }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);

    // The first devices update is the deviceUpdates write.
    const firstSet = (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
    expect(firstSet.status).toBe('online');
    expect((whereSpy.mock.calls as any[])[0]?.[0]).toEqual(
      and(and(eq(devices.id, 'device-1'), eq(devices.agentId, 'agent-1')), notInArray(devices.status, ['decommissioned', 'quarantined'])),
    );

    // Finding #10: a guard-rejected (0-row) write must NOT record a phantom
    // state transition.
    const { writeAuditEvent } = await import('../../services/auditEvents');
    expect(vi.mocked(writeAuditEvent)).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'agent.heartbeat.state_change' }),
    );
  });
});

// ---------------------------------------------------------------------
// Finding #10 — durable audit of security-relevant heartbeat state changes.
// The main-agent heartbeat mutates several security-relevant device fields
// (status, hostname, agentServerUrl, tcc/desktop access, main-agent-silent
// recovery) but previously left no persisted trail. These tests assert one
// content-minimal `agent.heartbeat.state_change` audit fires ONLY on a genuine
// transition, and NOT on a steady-state beat.
// ---------------------------------------------------------------------
describe('POST /agents/:id/heartbeat — state-change audit (finding #10)', () => {
  // Wire-valid shapes (see heartbeatSchema): a steady beat re-reports these
  // verbatim, a "change" flips an access-deciding field.
  const TCC = { screenRecording: true, accessibility: true, fullDiskAccess: true, checkedAt: '2026-09-01T00:00:00.000Z' };
  const DESKTOP = { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-01T00:00:00.000Z' };
  // Steady-state baseline the handler will diff against. status already online,
  // hostname/agentServerUrl/tcc/desktop already match what a steady beat sends.
  const baselineDevice = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    status: 'online',
    agentServerUrl: 'https://cp.example.com',
    tccPermissions: TCC,
    desktopAccess: DESKTOP,
    mainAgentSilentSince: null,
  };

  function arrange(deviceOverrides: Record<string, unknown> = {}) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(
      selectChainResolving([{ ...baselineDevice, ...deviceOverrides }]),
    );
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning([{ id: 'device-1' }])) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  async function beat(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function auditCalls() {
    const { writeAuditEvent } = await import('../../services/auditEvents');
    return vi
      .mocked(writeAuditEvent)
      .mock.calls.filter((c) => (c[1] as { action?: string })?.action === 'agent.heartbeat.state_change');
  }

  it('offline→online emits exactly one state_change audit carrying before/after status', async () => {
    arrange({ status: 'offline' });

    const resp = await beat({
      ...minimalHeartbeatBody,
      hostname: 'host-1', // unchanged
      serverUrl: 'https://cp.example.com', // unchanged
      tccPermissions: TCC, // unchanged
      desktopAccess: DESKTOP, // unchanged
    });
    expect(resp.status).toBe(200);

    const calls = await auditCalls();
    expect(calls).toHaveLength(1);
    const details = (calls[0]![1] as unknown as { details: { changes: any[] } }).details;
    expect(details.changes).toEqual([{ field: 'status', before: 'offline', after: 'online' }]);
    // Actor/resource shape mirrors the co-located threshold-scan audit.
    expect(calls[0]![1]).toMatchObject({
      orgId: 'org-1',
      actorType: 'agent',
      actorId: 'device-1', // = the :id path param (agentId), mirroring the threshold-scan audit
      resourceType: 'device',
      resourceId: 'device-1',
    });
  });

  it('logs only the start of a long mismatched ipHistoryUpdate.deviceId', async () => {
    arrange();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const resp = await beat({ ...minimalHeartbeatBody, ipHistoryUpdate: { deviceId: 'd'.repeat(1_000_000) } });
      expect(resp.status).toBe(200);
      const lines = warn.mock.calls.map((call) => call.map(String).join(' '));
      const mismatch = lines.find((line) => line.includes('mismatched ipHistoryUpdate.deviceId'));
      expect(mismatch).toBeDefined();
      expect(mismatch!.length).toBeLessThan(1_000);
    } finally {
      warn.mockRestore();
    }
  });

  it('hostname change emits a state_change audit with before/after', async () => {
    arrange(); // status already online, hostname host-1
    const resp = await beat({ ...minimalHeartbeatBody, hostname: 'renamed-host' });
    expect(resp.status).toBe(200);

    const calls = await auditCalls();
    expect(calls).toHaveLength(1);
    const changes = (calls[0]![1] as unknown as { details: { changes: any[] } }).details.changes;
    expect(changes).toContainEqual({ field: 'hostname', before: 'host-1', after: 'renamed-host' });
  });

  it('agentServerUrl change emits a state_change audit with before/after', async () => {
    arrange();
    const resp = await beat({ ...minimalHeartbeatBody, serverUrl: 'https://new-cp.example.com' });
    expect(resp.status).toBe(200);

    const changes = (await auditCalls())[0]?.[1] as unknown as { details: { changes: any[] } };
    expect(changes.details.changes).toContainEqual({
      field: 'agentServerUrl',
      before: 'https://cp.example.com',
      after: 'https://new-cp.example.com',
    });
  });

  it('a backup read protocol drop from 1 to 0 is audited per device and logged', async () => {
    arrange({ backupReadProtocolVersion: 1 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resp = await beat({ ...minimalHeartbeatBody });
    expect(resp.status).toBe(200);

    const calls = await auditCalls();
    expect(calls).toHaveLength(1);
    const changes = (calls[0]![1] as unknown as { details: { changes: any[] } }).details.changes;
    expect(changes).toContainEqual({ field: 'backupReadProtocolVersion', before: 1, after: 0 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('backup read protocol'),
      expect.objectContaining({ deviceId: 'device-1', orgId: 'org-1', before: 1, after: 0 }),
    );
    warn.mockRestore();
  });

  it.each([
    { name: 'steady at 1', before: 1, extra: { backupReadProtocolVersion: 1 } },
    { name: 'steady at 0', before: 0, extra: {} },
    { name: 'first report of 1', before: 0, extra: { backupReadProtocolVersion: 1 } },
  ])('no backup read protocol audit when $name', async ({ before, extra }) => {
    arrange({ backupReadProtocolVersion: before });
    const resp = await beat({ ...minimalHeartbeatBody, ...extra });
    expect(resp.status).toBe(200);
    const changes = (await auditCalls()).flatMap((c) => (c[1] as unknown as { details: { changes: any[] } }).details.changes);
    expect(changes.filter((ch) => ch.field === 'backupReadProtocolVersion')).toEqual([]);
  });

  describe('backup helper capability regression', () => {
    const regressed = vi.fn();
    beforeEach(async () => {
      regressed.mockReset();
      const { setBackupMetricsRecorder } = await import('../../services/backupMetrics');
      setBackupMetricsRecorder({ onCapabilityRegressed: regressed });
    });
    afterEach(async () => {
      const { setBackupMetricsRecorder } = await import('../../services/backupMetrics');
      setBackupMetricsRecorder(null);
    });

    async function regressionAudits() {
      const { writeAuditEvent } = await import('../../services/auditEvents');
      return vi
        .mocked(writeAuditEvent)
        .mock.calls.filter((c) => (c[1] as { action?: string })?.action === 'device.backup_capability.regressed')
        .map((c) => c[1] as unknown as Record<string, unknown>);
    }

    it('a lower integrity protocol is audited once as a capability regression', async () => {
      arrange({ backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 0 });
      const resp = await beat({ ...minimalHeartbeatBody, backupIntegrityProtocolVersion: 1 });
      expect(resp.status).toBe(200);

      const audits = await regressionAudits();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        orgId: 'org-1',
        actorType: 'agent',
        resourceType: 'device',
        resourceId: 'device-1',
        details: { capability: 'integrity', before: 2, after: 1 },
      });
      expect(regressed).toHaveBeenCalledTimes(1);
      expect(regressed).toHaveBeenCalledWith('integrity', 1);
      const changes = (await auditCalls()).flatMap((c) => (c[1] as unknown as { details: { changes: any[] } }).details.changes);
      expect(changes).toContainEqual({ field: 'backupIntegrityProtocolVersion', before: 2, after: 1 });
    });

    it('the first report after enrollment (stored NULL) is recorded, and is not a regression', async () => {
      arrange({ backupReadProtocolVersion: null, backupIntegrityProtocolVersion: null, backupWriteProtocolVersion: null });
      const resp = await beat({ ...minimalHeartbeatBody });
      expect(resp.status).toBe(200);
      expect(await regressionAudits()).toEqual([]);
      expect(regressed).not.toHaveBeenCalled();
    });

    it('a steady report after the drop is not audited again', async () => {
      arrange({ backupIntegrityProtocolVersion: 1 });
      const resp = await beat({ ...minimalHeartbeatBody, backupIntegrityProtocolVersion: 1 });
      expect(resp.status).toBe(200);
      expect(await regressionAudits()).toEqual([]);
      expect(regressed).not.toHaveBeenCalled();
    });

    it('an agent that stops reporting the fields drops them to 0 and audits each drop', async () => {
      arrange({ backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 1 });
      const resp = await beat({ ...minimalHeartbeatBody });
      expect(resp.status).toBe(200);

      const audits = await regressionAudits();
      expect(audits.map((a) => a.details)).toEqual([
        { capability: 'integrity', before: 2, after: 0 },
        { capability: 'write', before: 1, after: 0 },
      ]);
      expect(regressed.mock.calls).toEqual([['integrity', 1], ['write', 1]]);
    });

    it('an unknown future version reads as 0 and counts as a regression from 1', async () => {
      arrange({ backupIntegrityProtocolVersion: 1 });
      const resp = await beat({ ...minimalHeartbeatBody, backupIntegrityProtocolVersion: 3 });
      expect(resp.status).toBe(200);
      const audits = await regressionAudits();
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toEqual({ capability: 'integrity', before: 1, after: 0 });
    });

    it('the read protocol drop is also recorded as a capability regression', async () => {
      arrange({ backupReadProtocolVersion: 1 });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const resp = await beat({ ...minimalHeartbeatBody });
      expect(resp.status).toBe(200);
      const audits = await regressionAudits();
      expect(audits.map((a) => a.details)).toEqual([{ capability: 'read', before: 1, after: 0 }]);
      expect(regressed).toHaveBeenCalledWith('read', 1);
      warn.mockRestore();
    });

    it.each([
      { name: 'first report', before: {}, extra: { backupIntegrityProtocolVersion: 1, backupWriteProtocolVersion: 1 } },
      { name: 'upgrade', before: { backupIntegrityProtocolVersion: 1 }, extra: { backupIntegrityProtocolVersion: 2 } },
      { name: 'steady at 0', before: {}, extra: {} },
    ])('no capability regression audit on $name', async ({ before, extra }) => {
      arrange(before);
      const resp = await beat({ ...minimalHeartbeatBody, ...extra });
      expect(resp.status).toBe(200);
      expect(await regressionAudits()).toEqual([]);
      expect(regressed).not.toHaveBeenCalled();
    });

    // The agent sends explicit nulls when its probe of the installed helper
    // got no answer. That is unknown, not a drop: the last known value is
    // kept (a stored 0 or NULL reads as not reported yet) and nothing is
    // audited as a regression.
    describe('helper protocols reported as unknown (explicit null)', () => {
      const UNKNOWN = { backupReadProtocolVersion: null, backupIntegrityProtocolVersion: null, backupWriteProtocolVersion: null };

      function arrangeCapturing(deviceOverrides: Record<string, unknown>) {
        arrange(deviceOverrides);
        const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning([{ id: 'device-1' }])) }));
        updateMock.mockReturnValue({ set: setSpy });
        return () => (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
      }

      it('keeps the last known protocols and is not a regression', async () => {
        const update = arrangeCapturing({ backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 1 });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const resp = await beat({ ...minimalHeartbeatBody, ...UNKNOWN });
        expect(resp.status).toBe(200);

        const updateArg = update();
        expect(updateArg).toBeDefined();
        expect(Object.hasOwn(updateArg, 'backupReadProtocolVersion')).toBe(false);
        expect(Object.hasOwn(updateArg, 'backupIntegrityProtocolVersion')).toBe(false);
        expect(Object.hasOwn(updateArg, 'backupWriteProtocolVersion')).toBe(false);
        expect(await regressionAudits()).toEqual([]);
        expect(regressed).not.toHaveBeenCalled();
        const changes = (await auditCalls()).flatMap((c) => (c[1] as unknown as { details: { changes: any[] } }).details.changes);
        expect(changes.filter((ch) => String(ch.field).startsWith('backup'))).toEqual([]);
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('backup read protocol'), expect.anything());
        warn.mockRestore();
      });

      it('a device that has never reported stays unreported', async () => {
        const update = arrangeCapturing({ backupReadProtocolVersion: null, backupIntegrityProtocolVersion: null, backupWriteProtocolVersion: null });
        const resp = await beat({ ...minimalHeartbeatBody, ...UNKNOWN });
        expect(resp.status).toBe(200);

        const updateArg = update();
        for (const field of ['backupReadProtocolVersion', 'backupIntegrityProtocolVersion', 'backupWriteProtocolVersion']) {
          expect(updateArg[field] ?? null).toBeNull();
        }
        expect(await regressionAudits()).toEqual([]);
        expect(regressed).not.toHaveBeenCalled();
      });

      it('a stored 0 becomes unreported, and a stored positive value is kept', async () => {
        const update = arrangeCapturing({ backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 0, backupWriteProtocolVersion: 0 });
        const resp = await beat({ ...minimalHeartbeatBody, ...UNKNOWN });
        expect(resp.status).toBe(200);

        const updateArg = update();
        expect(Object.hasOwn(updateArg, 'backupReadProtocolVersion')).toBe(false);
        expect(updateArg.backupIntegrityProtocolVersion).toBeNull();
        expect(updateArg.backupWriteProtocolVersion).toBeNull();
        expect(await regressionAudits()).toEqual([]);
        expect(regressed).not.toHaveBeenCalled();
        // The move to "not reported yet" is still visible per device.
        const changes = (await auditCalls()).flatMap((c) => (c[1] as unknown as { details: { changes: any[] } }).details.changes);
        expect(changes.filter((ch) => String(ch.field).startsWith('backup'))).toEqual([
          { field: 'backupIntegrityProtocolVersion', before: 0, after: null },
          { field: 'backupWriteProtocolVersion', before: 0, after: null },
        ]);
      });

      it('an unknown report from a helper older than a stored protocol leaves that protocol unreported', async () => {
        const update = arrangeCapturing({ backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 1 });
        const resp = await beat({ ...minimalHeartbeatBody, ...UNKNOWN, backupVersion: '0.118.2' });
        expect(resp.status).toBe(200);

        const updateArg = update();
        // 0.118 implements brokered reads, not snapshot integrity or brokered writes.
        expect(Object.hasOwn(updateArg, 'backupReadProtocolVersion')).toBe(false);
        expect(updateArg.backupIntegrityProtocolVersion).toBeNull();
        expect(updateArg.backupWriteProtocolVersion).toBeNull();
        expect(await regressionAudits()).toEqual([]);
        const changes = (await auditCalls()).flatMap((c) => (c[1] as unknown as { details: { changes: any[] } }).details.changes);
        expect(changes.filter((ch) => String(ch.field).startsWith('backup') && ch.field !== 'backupVersion')).toEqual([
          { field: 'backupIntegrityProtocolVersion', before: 2, after: null },
          { field: 'backupWriteProtocolVersion', before: 1, after: null },
        ]);
      });

      it('an unknown report from a current helper keeps the stored protocols', async () => {
        const update = arrangeCapturing({ backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 1 });
        const resp = await beat({ ...minimalHeartbeatBody, ...UNKNOWN, backupVersion: '0.120.0' });
        expect(resp.status).toBe(200);
        const updateArg = update();
        expect(Object.hasOwn(updateArg, 'backupIntegrityProtocolVersion')).toBe(false);
        expect(Object.hasOwn(updateArg, 'backupWriteProtocolVersion')).toBe(false);
      });

      it('a helper that answers 0 is still a real drop and is audited', async () => {
        const update = arrangeCapturing({ backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 2, backupWriteProtocolVersion: 1 });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const resp = await beat({
          ...minimalHeartbeatBody,
          backupReadProtocolVersion: 0,
          backupIntegrityProtocolVersion: 0,
          backupWriteProtocolVersion: 0,
        });
        expect(resp.status).toBe(200);

        const updateArg = update();
        expect(updateArg.backupReadProtocolVersion).toBe(0);
        expect(updateArg.backupIntegrityProtocolVersion).toBe(0);
        expect(updateArg.backupWriteProtocolVersion).toBe(0);
        expect((await regressionAudits()).map((a) => a.details)).toEqual([
          { capability: 'read', before: 1, after: 0 },
          { capability: 'integrity', before: 2, after: 0 },
          { capability: 'write', before: 1, after: 0 },
        ]);
        warn.mockRestore();
      });
    });

    it('audits a missing seed protocol after a version one report', async () => {
      arrange({ backupSeedProtocolVersion: 1 });
      expect((await beat(minimalHeartbeatBody)).status).toBe(200);
      expect((await regressionAudits()).map(a => a.details)).toEqual([{ capability: 'seed', before: 1, after: 0 }]);
      expect(await auditCalls()).toContainEqual([expect.anything(), expect.objectContaining({
        details: { changes: expect.arrayContaining([{ field: 'backupSeedProtocolVersion', before: 1, after: 0 }]) },
      })]);
    });

    it.each([
      [1, true, 2], [1, false, 1], [1, undefined, 1], [1, 'true', 1], [1, null, 1],
      [0, true, 0], [2, true, 0], [null, undefined, null], [undefined, true, 0], ['1', true, 0],
      [0, undefined, 0], [2, undefined, 0], [undefined, undefined, 0], ['1', undefined, 0],
    ] as const)('stores protocol %o and automatic slicing %o as %o', async (reported, autoSlice, expected) => {
      arrange({ backupSeedProtocolVersion: expected === 2 ? 1 : 2 });
      const set = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning([{ id: 'device-1' }])) }));
      updateMock.mockReturnValue({ set });
      const resp = await beat({ ...minimalHeartbeatBody, backupSeedProtocolVersion: reported, backupSeedAutoSlice: autoSlice });
      expect(resp.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ backupSeedProtocolVersion: expected }));
      const audits = (await regressionAudits()).map(a => a.details);
      expect(audits).toEqual(expected === 2 || expected === null ? [] : [{ capability: 'seed', before: 2, after: expected }]);
      if (expected === null) {
        expect(await auditCalls()).toContainEqual([expect.anything(), expect.objectContaining({
          details: { changes: expect.arrayContaining([{ field: 'backupSeedProtocolVersion', before: 2, after: null }]) },
        })]);
      }
    });

    it.each([
      [1, true, 2], [1, undefined, 1], [null, undefined, null], [0, true, 0], [undefined, undefined, 0],
    ] as const)('uses the carrying beat for seed delivery (%o, %o)', async (reported, autoSlice, expected) => {
      arrange({ backupSeedProtocolVersion: expected === 2 ? 1 : 2 });
      const { deliveryRefreshers } = await import('../../services/commandDelivery');
      const refresh = vi.fn(async (payload: Record<string, unknown>) => payload);
      deliveryRefreshers.seed_probe = refresh;
      try {
        claimPendingCommandsForDeviceMock.mockResolvedValueOnce([{
          id: 'cmd-seed', deviceId: 'device-1', type: 'seed_probe', payload: {}, executedAt: new Date(),
        }]);
        const resp = await beat({ ...minimalHeartbeatBody, backupSeedProtocolVersion: reported, backupSeedAutoSlice: autoSlice });
        expect(resp.status).toBe(200);
        expect(refresh).toHaveBeenCalledWith({}, expect.objectContaining({ reportedBackupSeedProtocolVersion: expected }));
      } finally {
        delete deliveryRefreshers.seed_probe;
      }
    });

    it.each([
      [1, 1], [0, 0], [2, 0], [null, null], [undefined, 0], ['1', 0],
    ])('replaces stored manifest segments capability on a %p beat with %p', async (reported, expected) => {
      arrange({ backupManifestProtocolVersion: 1 });
      const set = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning([{ id: 'device-1' }])) }));
      updateMock.mockReturnValue({ set });
      const resp = await beat({ ...minimalHeartbeatBody, backupManifestProtocolVersion: reported });
      expect(resp.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ backupManifestProtocolVersion: expected }));
      if (expected === 0) {
        expect((await regressionAudits()).map((a) => a.details)).toEqual([
          { capability: 'manifest_segments', before: 1, after: 0 },
        ]);
        expect(regressed).toHaveBeenCalledTimes(1);
        expect(regressed).toHaveBeenCalledWith('manifest_segments', 1);
      }
    });

    // #13125 W05a — the Hyper-V checkpoint capability is its own field and
    // column. Unlike the protocols above, a null beat never keeps a stored
    // positive value: a downgraded helper whose probe fails must not keep it.
    describe('Hyper-V checkpoint capability', () => {
      function arrangeCapturing(deviceOverrides: Record<string, unknown>) {
        arrange(deviceOverrides);
        const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning([{ id: 'device-1' }])) }));
        updateMock.mockReturnValue({ set: setSpy });
        return () => (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
      }

      it.each([
        { name: '1', reported: 1, expected: 1 },
        { name: '0', reported: 0, expected: 0 },
        { name: 'an unknown future version', reported: 2, expected: 0 },
        { name: 'a string', reported: '1', expected: 0 },
      ])('writes backupHypervCheckpointProtocolVersion from the beat: $name', async ({ reported, expected }) => {
        const update = arrangeCapturing({ backupHypervCheckpointProtocolVersion: null });
        const resp = await beat({ ...minimalHeartbeatBody, backupHypervCheckpointProtocolVersion: reported });
        expect(resp.status).toBe(200);
        expect(update().backupHypervCheckpointProtocolVersion).toBe(expected);
      });

      it('never keeps a stored capability across a null beat', async () => {
        const update = arrangeCapturing({
          backupWriteProtocolVersion: 2,
          backupHypervCheckpointProtocolVersion: 1,
        });
        const resp = await beat({
          ...minimalHeartbeatBody,
          backupWriteProtocolVersion: null,
          backupHypervCheckpointProtocolVersion: null,
          backupVersion: '0.130.0',
        });
        expect(resp.status).toBe(200);
        const updateArg = update();
        expect(Object.hasOwn(updateArg, 'backupHypervCheckpointProtocolVersion')).toBe(true);
        expect(updateArg.backupHypervCheckpointProtocolVersion).toBeNull();
        // The write protocol keeps its last known value across the same beat.
        expect(Object.hasOwn(updateArg, 'backupWriteProtocolVersion')).toBe(false);
        // Unknown is not a regression; the move to unreported is a state change.
        expect(await regressionAudits()).toEqual([]);
        const changes = (await auditCalls()).flatMap((c) => (c[1] as unknown as { details: { changes: any[] } }).details.changes);
        expect(changes).toContainEqual({ field: 'backupHypervCheckpointProtocolVersion', before: 1, after: null });
      });

      it('writes 0 when an older agent omits the field, and audits the drop', async () => {
        const update = arrangeCapturing({ backupHypervCheckpointProtocolVersion: 1 });
        const resp = await beat({ ...minimalHeartbeatBody });
        expect(resp.status).toBe(200);
        expect(update().backupHypervCheckpointProtocolVersion).toBe(0);
        expect((await regressionAudits()).map((a) => a.details)).toEqual([
          { capability: 'hyperv_checkpoint', before: 1, after: 0 },
        ]);
        expect(regressed).toHaveBeenCalledWith('hyperv_checkpoint', 1);
      });

      it('a first report of 1 is not a regression', async () => {
        arrangeCapturing({ backupHypervCheckpointProtocolVersion: null });
        const resp = await beat({ ...minimalHeartbeatBody, backupHypervCheckpointProtocolVersion: 1 });
        expect(resp.status).toBe(200);
        expect(await regressionAudits()).toEqual([]);
      });
    });

    it('a write the status guard rejected is never audited as a regression', async () => {
      arrange({ backupIntegrityProtocolVersion: 2 });
      updateMock.mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning([])) })),
      });
      const resp = await beat({ ...minimalHeartbeatBody });
      expect(resp.status).toBe(200);
      expect(await regressionAudits()).toEqual([]);
      expect(regressed).not.toHaveBeenCalled();
    });
  });

  it('tccPermissions change emits a state_change audit', async () => {
    arrange();
    const resp = await beat({
      ...minimalHeartbeatBody,
      tccPermissions: { ...TCC, screenRecording: false },
    });
    expect(resp.status).toBe(200);

    const changes = ((await auditCalls())[0]?.[1] as unknown as { details: { changes: any[] } }).details.changes;
    expect(changes).toContainEqual({
      field: 'tccPermissions',
      before: TCC,
      after: { ...TCC, screenRecording: false },
    });
  });

  it('desktopAccess change emits a state_change audit', async () => {
    arrange();
    const resp = await beat({
      ...minimalHeartbeatBody,
      desktopAccess: { ...DESKTOP, mode: 'unavailable' },
    });
    expect(resp.status).toBe(200);

    const changes = ((await auditCalls())[0]?.[1] as unknown as { details: { changes: any[] } }).details.changes;
    expect(changes).toContainEqual({
      field: 'desktopAccess',
      before: DESKTOP,
      after: { ...DESKTOP, mode: 'unavailable' },
    });
  });

  it('main-agent recovery (mainAgentSilentSince non-null→null) emits a mainAgentSilent transition', async () => {
    arrange({ mainAgentSilentSince: new Date(Date.now() - 5 * 60 * 1000) });
    const resp = await beat({
      ...minimalHeartbeatBody,
      hostname: 'host-1',
      serverUrl: 'https://cp.example.com',
      tccPermissions: TCC,
      desktopAccess: DESKTOP,
    });
    expect(resp.status).toBe(200);

    const changes = ((await auditCalls())[0]?.[1] as unknown as { details: { changes: any[] } }).details.changes;
    expect(changes).toContainEqual({ field: 'mainAgentSilent', before: true, after: false });
  });

  it('steady-state heartbeat (nothing security-relevant changed) emits NO audit', async () => {
    arrange(); // baseline already online with matching fields
    const resp = await beat({
      ...minimalHeartbeatBody,
      // Re-report identical values — must not be treated as changes.
      hostname: 'host-1',
      serverUrl: 'https://cp.example.com',
      tccPermissions: TCC,
      desktopAccess: DESKTOP,
    });
    expect(resp.status).toBe(200);

    expect(await auditCalls()).toHaveLength(0);
  });

  // #4340 — the agent stamps a fresh `checkedAt` on tccPermissions and
  // desktopAccess on EVERY heartbeat (macOS/Linux). A raw JSON.stringify diff
  // therefore read every such beat as a "change" and chained one audit row per
  // device per minute. Only the access-deciding fields may count as a change.
  describe('checkedAt-only re-reports (#4340)', () => {
    const storedTcc = {
      screenRecording: true,
      accessibility: true,
      fullDiskAccess: false,
      remoteDesktop: null,
      checkedAt: '2026-09-01T00:00:00.000Z',
    };
    const storedDesktop = {
      mode: 'user_session',
      loginUiReachable: true,
      virtualDisplayReady: false,
      reason: null,
      remoteDesktopPermission: null,
      checkedAt: '2026-09-01T00:00:00.000Z',
    };
    const later = '2026-09-01T00:01:00.000Z';

    it('a heartbeat whose tcc/desktop state differs only in checkedAt emits NO audit', async () => {
      arrange({ tccPermissions: storedTcc, desktopAccess: storedDesktop });
      const resp = await beat({
        ...minimalHeartbeatBody,
        hostname: 'host-1',
        serverUrl: 'https://cp.example.com',
        // Agent omits the null optionals on the wire — still not a change.
        tccPermissions: { screenRecording: true, accessibility: true, fullDiskAccess: false, checkedAt: later },
        desktopAccess: { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: false, checkedAt: later },
      });
      expect(resp.status).toBe(200);

      expect(await auditCalls()).toHaveLength(0);
    });

    it('a real tcc permission flip is still audited even when checkedAt also moved', async () => {
      arrange({ tccPermissions: storedTcc, desktopAccess: storedDesktop });
      const reported = { ...storedTcc, screenRecording: false, checkedAt: later };
      const resp = await beat({
        ...minimalHeartbeatBody,
        hostname: 'host-1',
        serverUrl: 'https://cp.example.com',
        tccPermissions: reported,
        desktopAccess: { ...storedDesktop, checkedAt: later },
      });
      expect(resp.status).toBe(200);

      const calls = await auditCalls();
      expect(calls).toHaveLength(1);
      const changes = (calls[0]![1] as unknown as { details: { changes: any[] } }).details.changes;
      expect(changes).toEqual([{ field: 'tccPermissions', before: storedTcc, after: reported }]);
    });

    it('a real desktopAccess mode change is still audited even when checkedAt also moved', async () => {
      arrange({ tccPermissions: storedTcc, desktopAccess: storedDesktop });
      const reported = { ...storedDesktop, mode: 'login_window', checkedAt: later };
      const resp = await beat({
        ...minimalHeartbeatBody,
        hostname: 'host-1',
        serverUrl: 'https://cp.example.com',
        tccPermissions: { ...storedTcc, checkedAt: later },
        desktopAccess: reported,
      });
      expect(resp.status).toBe(200);

      const calls = await auditCalls();
      expect(calls).toHaveLength(1);
      const changes = (calls[0]![1] as unknown as { details: { changes: any[] } }).details.changes;
      expect(changes).toEqual([{ field: 'desktopAccess', before: storedDesktop, after: reported }]);
    });
  });

  it('batches multiple simultaneous changes into a single audit event', async () => {
    arrange({ status: 'offline' });
    const resp = await beat({
      ...minimalHeartbeatBody,
      hostname: 'renamed-host',
      serverUrl: 'https://new-cp.example.com',
    });
    expect(resp.status).toBe(200);

    const calls = await auditCalls();
    expect(calls).toHaveLength(1); // ONE event, not three
    const fields = (calls[0]![1] as unknown as { details: { changes: any[] } }).details.changes.map((c) => c.field);
    expect(fields).toEqual(expect.arrayContaining(['status', 'hostname', 'agentServerUrl']));
  });
});

// ---------------------------------------------------------------------
// #5250 — desktopAccess change publishes device.updated so pages holding the
// event stream open (Remote Tools' Connect Desktop button) can refresh
// without a remount. Was previously written to devices + audited (finding
// #10 above) but never pushed as a live event, unlike agentVersion.
// ---------------------------------------------------------------------
describe('POST /agents/:id/heartbeat — desktopAccess change publishes device.updated (#5250)', () => {
  const baselineDevice = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'macos',
    osVersion: '14.5',
    osBuild: null,
    architecture: 'arm64',
    agentVersion: '0.65.10',
    deviceRole: 'workstation',
    deviceRoleSource: 'auto',
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    status: 'online',
    desktopAccess: { mode: 'unavailable', loginUiReachable: false, virtualDisplayReady: false, checkedAt: '2026-09-01T00:00:00.000Z' },
    mainAgentSilentSince: null,
  };

  function arrange(deviceOverrides: Record<string, unknown> = {}) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    selectMock.mockReturnValueOnce(
      selectChainResolving([{ ...baselineDevice, ...deviceOverrides }]),
    );
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning([{ id: 'device-1' }])) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  async function beat(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('desktopAccess recovering from unavailable → available publishes device.updated with fields:[desktopAccess]', async () => {
    arrange(); // baseline: mode 'unavailable'
    const recovered = {
      mode: 'user_session',
      loginUiReachable: true,
      virtualDisplayReady: true,
      checkedAt: '2026-09-08T12:00:00.000Z',
    };

    const resp = await beat({ ...minimalHeartbeatBody, desktopAccess: recovered });
    expect(resp.status).toBe(200);

    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).toHaveBeenCalledWith(
      'device.updated',
      'org-1',
      expect.objectContaining({
        deviceId: 'device-1',
        fields: ['desktopAccess'],
        desktopAccess: recovered,
      }),
      'heartbeat',
      expect.objectContaining({ siteId: 'site-1' }),
    );
  });

  it('desktopAccess dropping from user_session → unavailable publishes device.updated (degrading transition)', async () => {
    arrange({
      desktopAccess: { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-01T00:00:00.000Z' },
    });
    const dropped = {
      mode: 'unavailable',
      loginUiReachable: false,
      virtualDisplayReady: false,
      reason: 'helper_not_connected',
      checkedAt: '2026-09-08T12:00:00.000Z',
    };

    const resp = await beat({ ...minimalHeartbeatBody, desktopAccess: dropped });
    expect(resp.status).toBe(200);

    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).toHaveBeenCalledWith(
      'device.updated',
      'org-1',
      expect.objectContaining({ deviceId: 'device-1', fields: ['desktopAccess'], desktopAccess: dropped }),
      'heartbeat',
      expect.objectContaining({ siteId: 'site-1' }),
    );
  });

  // #5250 review — the agent recomputes `checkedAt` fresh on EVERY heartbeat
  // regardless of whether access actually changed (it calls time.Now().UTC()
  // unconditionally on mac/Linux). A test that reuses an IDENTICAL
  // checkedAt for baseline and report (as a naive re-report test would) can
  // never catch a raw JSON.stringify diff spamming device.updated on every
  // heartbeat — production heartbeats never repeat a timestamp. This is the
  // realistic steady-state case: same mode/reachability, DIFFERENT
  // checkedAt, must still NOT publish.
  it('steady-state desktopAccess re-report with only checkedAt differing does NOT publish device.updated', async () => {
    arrange({
      desktopAccess: { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-01T00:00:00.000Z' },
    });

    const resp = await beat({
      ...minimalHeartbeatBody,
      // Same mode/reachability as baseline; only the timestamp moved, as a
      // real re-report from the agent always does.
      desktopAccess: { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-08T12:00:00.000Z' },
    });
    expect(resp.status).toBe(200);

    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).not.toHaveBeenCalledWith(
      'device.updated',
      expect.anything(),
      expect.objectContaining({ fields: ['desktopAccess'] }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('heartbeat with no desktopAccess reported does NOT publish device.updated for desktopAccess', async () => {
    arrange(); // baseline desktopAccess 'unavailable'

    const resp = await beat({ ...minimalHeartbeatBody }); // no desktopAccess field at all
    expect(resp.status).toBe(200);

    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).not.toHaveBeenCalledWith(
      'device.updated',
      expect.anything(),
      expect.objectContaining({ fields: ['desktopAccess'] }),
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('desktopAccessMeaningfullyChanged (#5250)', () => {
  it('is false when both are null/undefined', async () => {
    const { desktopAccessMeaningfullyChanged } = await import('./heartbeat');
    expect(desktopAccessMeaningfullyChanged(null, undefined)).toBe(false);
  });

  it('is false when only checkedAt differs', async () => {
    const { desktopAccessMeaningfullyChanged } = await import('./heartbeat');
    expect(
      desktopAccessMeaningfullyChanged(
        { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-01T00:00:00.000Z' },
        { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-08T00:00:00.000Z' },
      ),
    ).toBe(false);
  });

  it('is true when mode differs', async () => {
    const { desktopAccessMeaningfullyChanged } = await import('./heartbeat');
    expect(
      desktopAccessMeaningfullyChanged(
        { mode: 'unavailable', loginUiReachable: false, virtualDisplayReady: false, checkedAt: '2026-09-01T00:00:00.000Z' },
        { mode: 'user_session', loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-08T00:00:00.000Z' },
      ),
    ).toBe(true);
  });

  it('is true when reason differs (mode unchanged)', async () => {
    const { desktopAccessMeaningfullyChanged } = await import('./heartbeat');
    expect(
      desktopAccessMeaningfullyChanged(
        { mode: 'unavailable', loginUiReachable: false, virtualDisplayReady: false, reason: 'helper_not_connected', checkedAt: '2026-09-01T00:00:00.000Z' },
        { mode: 'unavailable', loginUiReachable: false, virtualDisplayReady: false, reason: 'missing_permission', checkedAt: '2026-09-08T00:00:00.000Z' },
      ),
    ).toBe(true);
  });

  it('is true when transitioning from null to a value and vice versa', async () => {
    const { desktopAccessMeaningfullyChanged } = await import('./heartbeat');
    const state = { mode: 'user_session' as const, loginUiReachable: true, virtualDisplayReady: true, checkedAt: '2026-09-01T00:00:00.000Z' };
    expect(desktopAccessMeaningfullyChanged(null, state)).toBe(true);
    expect(desktopAccessMeaningfullyChanged(state, null)).toBe(true);
  });
});

describe('POST /agents/:id/heartbeat — agentRuntime gauges (#2389)', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Device lookup → returns a row
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          osVersion: 'Ubuntu 22.04',
          osBuild: null,
          architecture: 'amd64',
          agentVersion: '0.65.10',
          deviceRole: 'server',
          deviceRoleSource: 'auto',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );

    updateMock.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => whereResultWithReturning()),
      })),
    });

    selectMock.mockReturnValue(selectChainResolving([]));
    getActiveTrustKeysetMock.mockResolvedValue([]);
  });

  // Finds the deviceMetrics insert among all insert calls by its cpuPercent
  // marker column, so an unrelated insert (audit, agent logs) can't be
  // mistaken for it.
  function findMetricsInsert(valuesSpy: ReturnType<typeof vi.fn>): Record<string, unknown> | undefined {
    return valuesSpy.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((v) => v && typeof v === 'object' && 'cpuPercent' in v);
  }

  it('persists agentRuntime into device_metrics.custom_metrics', async () => {
    const valuesSpy = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values: valuesSpy });

    const agentRuntime = {
      heapAllocBytes: 12_345_678,
      heapInuseBytes: 23_456_789,
      heapReleasedBytes: 1_048_576,
      sysBytes: 99_999_999,
      numGc: 42,
      goroutines: 87,
    };

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, agentRuntime }),
    });

    expect(resp.status).toBe(200);
    const metricsInsert = findMetricsInsert(valuesSpy);
    expect(metricsInsert).toBeDefined();
    expect(metricsInsert?.customMetrics).toEqual({ agentRuntime });
  });

  it('writes customMetrics: null when an old agent omits agentRuntime', async () => {
    const valuesSpy = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values: valuesSpy });

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const metricsInsert = findMetricsInsert(valuesSpy);
    expect(metricsInsert).toBeDefined();
    expect(metricsInsert?.customMetrics).toBeNull();
  });

  // The counter is bumped from what the writer returned, after the org
  // transaction: a beat that rolls back must not count (#14216).
  it('counts the stored sample once, after the org transaction has ended', async () => {
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    const { metricsRegistry } = await import('../../services/metricsRegistry');
    const written = async () => {
      const metric = await metricsRegistry.getSingleMetric('breeze_metric_rows_written_total')!.get();
      return metric.values.find((v) => v.labels.table === 'device_metrics')?.value ?? 0;
    };
    const before = await written();
    const atTransactionEnd: number[] = [];
    withDbAccessContextMock.mockImplementationOnce(async (_context: unknown, fn: () => Promise<unknown>) => {
      const result = await fn();
      atTransactionEnd.push(await written());
      return result;
    });

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    expect(atTransactionEnd).toEqual([before]);
    expect(await written()).toBe(before + 1);
  });

  // NOTE: schema-level tolerance (malformed agentRuntime dropped via .catch)
  // is covered in schemas.heartbeatTolerance.test.ts — this route test mocks
  // zValidator out, so the handler never sees schema-dropped fields.

  it('warns loudly (no metrics insert) when agentRuntime arrives without metrics', async () => {
    // The gauges ride the device_metrics insert; when OS metrics collection
    // failed there is no row to attach them to, and that drop must be
    // observable (see #2389 review) — not silent.
    const valuesSpy = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values: valuesSpy });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { metrics: _omitted, ...noMetricsBody } = minimalHeartbeatBody;
      const resp = await buildApp().request('/agents/device-1/heartbeat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...noMetricsBody,
          metricsAvailable: false,
          agentRuntime: {
            heapAllocBytes: 1,
            heapInuseBytes: 2,
            heapReleasedBytes: 3,
            sysBytes: 4,
            numGc: 5,
            goroutines: 6,
          },
        }),
      });

      expect(resp.status).toBe(200);
      expect(findMetricsInsert(valuesSpy)).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('agentRuntime received without metrics'),
        expect.objectContaining({ deviceId: 'device-1', goroutines: 6 }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('POST /agents/:id/heartbeat — the carrying beat hands its Hyper-V checkpoint capability to delivery (#13125 W05a)', () => {
  const claimedAt = new Date('2026-07-13T00:00:00Z');
  const checkpointBackup = {
    id: 'cmd-hv',
    type: 'hyperv_backup',
    payload: { vmName: 'vm-a', backupMethod: 'checkpoint' },
    executedAt: claimedAt,
  };
  let seen: Array<Record<string, unknown>> = [];
  let original: Record<string, unknown>;

  beforeEach(async () => {
    vi.clearAllMocks();
    seen = [];
    const { deliveryRefreshers } = await import('../../services/commandDelivery');
    original = { ...deliveryRefreshers };
    deliveryRefreshers.hyperv_backup = async (p, ctx) => {
      seen.push(ctx as unknown as Record<string, unknown>);
      return p;
    };
    getActiveTrustKeysetMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  });

  afterEach(async () => {
    const { deliveryRefreshers } = await import('../../services/commandDelivery');
    for (const key of Object.keys(deliveryRefreshers)) delete deliveryRefreshers[key];
    Object.assign(deliveryRefreshers, original);
  });

  it.each([
    { name: 'reported 1', extra: { backupHypervCheckpointProtocolVersion: 1 }, expected: 1 },
    { name: 'reported null (probe got no answer)', extra: { backupHypervCheckpointProtocolVersion: null }, expected: null },
    { name: 'absent (older agent)', extra: {}, expected: 0 },
  ])('$name', async ({ extra, expected }) => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'windows',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
          backupHypervCheckpointProtocolVersion: 1,
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([checkpointBackup]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...extra }),
    });

    expect(resp.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(Object.hasOwn(seen[0]!, 'reportedBackupHypervCheckpointProtocolVersion')).toBe(true);
    expect(seen[0]!.reportedBackupHypervCheckpointProtocolVersion).toBe(expected);
  });
});

describe('POST /agents/:id/heartbeat — undecryptable claimed commands are released, siblings deliver (#2414)', () => {
  const claimedAt = new Date('2026-07-13T00:00:00Z');
  const goodCommand = {
    id: 'cmd-good',
    type: 'run_script',
    payload: { scriptId: 'script-1' },
    executedAt: claimedAt,
  };
  // A well-formed-looking but undecryptable sensitive payload (e.g. after an
  // APP_ENCRYPTION_KEY rotation) — the real services/commandDelivery +
  // sensitiveCommandPayload modules run here, so decryption genuinely fails.
  const undecryptableCommand = {
    id: 'cmd-bad',
    type: 'encryption_rotate_key',
    payload: { password: 'enc:v3:deadbeef:not-real-ciphertext' },
    executedAt: claimedAt,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });
  });

  it('agent path: releases the undecryptable command back to pending and still delivers its sibling', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([goodCommand, undecryptableCommand]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { commands: Array<{ id: string }> };
    // The decryptable sibling still delivers; the undecryptable one is dropped
    // from the response...
    expect(body.commands.map((cmd) => cmd.id)).toEqual(['cmd-good']);
    // ...and released back to pending (NOT stranded as 'sent' awaiting a
    // misattributed agent-timeout reap).
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-bad', claimedAt, 'same_transaction');
    const { captureException } = await import('../../services/sentry');
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('commandId=cmd-bad'),
      }),
    );
  });

  it('watchdog path: releases the undecryptable command back to pending and still delivers its sibling', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          lastSeenAt: new Date(),
          mainAgentSilentSince: null,
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([goodCommand, undecryptableCommand]);

    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentVersion: '0.65.15', role: 'watchdog', watchdogState: 'MONITORING' }),
    });

    expect(resp.status).toBe(200);
    expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledWith({ deviceId: 'device-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'watchdog', undefined);
    const body = (await resp.json()) as { commands: Array<{ id: string }> };
    expect(body.commands.map((cmd) => cmd.id)).toEqual(['cmd-good']);
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-bad', claimedAt, 'same_transaction');
  });

  it('agent path: normal delivery is untouched — every claimed command decrypts, nothing is released', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([goodCommand]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-breeze-agent-session': 'AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2, pamReconciliationResetProtocolVersion: 1, pamUserNotifyProtocolVersion: 1 },
      }),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { commands: Array<{ id: string; type: string; payload: unknown }> };
    expect(body.commands).toEqual([
      { id: 'cmd-good', type: 'run_script', payload: { scriptId: 'script-1' } },
    ]);
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledWith(
      { deviceId: 'device-1', agentId: 'agent-1', installIncarnation: 1, agentSessionId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa' }, 10, 'agent', undefined,
      { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2, pamReconciliationResetProtocolVersion: 1, pamUserNotifyProtocolVersion: 1 },
    );
  });

  // #2774 — the heartbeat is the PRIMARY command carrier (the GET poll is
  // watchdog-failover only), so this is the filter that actually stops a
  // departing customer's machines from executing scripts/automations queued
  // by workers AFTER drain entry cancelled the then-pending set.
  it('agent path: narrows the claim to self_uninstall when the tenant is draining', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([]);

    const resp = await buildDrainingApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledWith(
      { deviceId: 'device-1', agentId: 'agent-1', installIncarnation: 1, agentSessionId: null },
      10,
      'agent',
      ['self_uninstall'],
      { peripheralPolicyProtocolVersion: 0, rollbackProtocolVersion: 0, pamLifetimeProtocolVersion: 0, pamReconciliationResetProtocolVersion: 0, pamUserNotifyProtocolVersion: 0 },
    );
  });

  // #3409 PR4c-2 Amendment A — the claim gate trusts the capability THIS
  // heartbeat REPORTED, not the stored column. The device write that persists
  // it is guarded on the device not being decommissioned/quarantined and is a
  // separate statement from the claim, so a stale stored 1 must never win over
  // a reported 0. Proven by asserting the capability SELECT never happens:
  // the only possible source of the verdict is the reported value.
  const capabilitySelects = () =>
    selectMock.mock.calls.filter(
      (call) => call[0] && typeof call[0] === 'object' && 'scriptSecretEnvVersion' in (call[0] as object),
    );

  const secretCommand = {
    id: 'cmd-secret',
    type: 'script',
    deviceId: 'device-1',
    payload: { scriptId: 'script-1', secretEnvEnvelope: 'enc:v3:key-1:ciphertext' },
    executedAt: claimedAt,
  };

  const seedAgentDeviceLookup = () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
  };

  it('agent path: withholds a secret-bearing command when THIS beat reports capability 0', async () => {
    seedAgentDeviceLookup();
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([goodCommand, secretCommand]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { scriptSecretEnvVersion: 0 },
      }),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { commands: Array<{ id: string }> };
    expect(body.commands.map((cmd) => cmd.id)).toEqual(['cmd-good']);
    expect(JSON.stringify(body)).not.toContain('secretEnvEnvelope');
    // Terminal, NOT released back to pending — an incapable agent would just
    // re-claim it.
    expect(releaseClaimedCommandDeliveryMock).not.toHaveBeenCalled();
    // The verdict came from the report, not from a (possibly stale) read.
    expect(capabilitySelects()).toHaveLength(0);
  });

  // Capability 1: the gate must NOT withhold. The stand-in envelope here is not
  // decryptable (no keyring in this suite), so the command then falls into the
  // ordinary #2414 decrypt-failure path — being RELEASED back to pending is
  // precisely the proof that the gate passed it through instead of driving it
  // terminal, which is the one thing the gate would have done at capability 0.
  it('agent path: passes the secret-bearing command through the gate when THIS beat reports capability 1, with no capability read', async () => {
    seedAgentDeviceLookup();
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([goodCommand, secretCommand]);

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...minimalHeartbeatBody,
        securityCapabilities: { scriptSecretEnvVersion: 1 },
      }),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { commands: Array<{ id: string }> };
    expect(body.commands.map((cmd) => cmd.id)).toEqual(['cmd-good']);
    expect(releaseClaimedCommandDeliveryMock).toHaveBeenCalledWith('cmd-secret', claimedAt, 'same_transaction');
    expect(capabilitySelects()).toHaveLength(0);
  });

  it('watchdog path: withholds a secret-bearing command when the beat reports capability 0', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          lastSeenAt: new Date(),
          mainAgentSilentSince: null,
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([goodCommand, secretCommand]);

    const resp = await buildWatchdogApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentVersion: '0.65.15', role: 'watchdog', watchdogState: 'MONITORING' }),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { commands: Array<{ id: string }> };
    expect(body.commands.map((cmd) => cmd.id)).toEqual(['cmd-good']);
    expect(capabilitySelects()).toHaveLength(0);
  });

  it('watchdog path: narrows the claim to self_uninstall when the tenant is draining', async () => {
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          lastSeenAt: new Date(),
          mainAgentSilentSince: null,
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([]);

    const resp = await buildDrainingApp('watchdog').request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentVersion: '0.65.15', role: 'watchdog', watchdogState: 'MONITORING' }),
    });

    expect(resp.status).toBe(200);
    expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledWith({ deviceId: 'device-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'watchdog', [
      'self_uninstall',
    ]);
  });
});

// #2434 — the service/process monitoring ingest persists an agent-supplied
// free-form `details` blob straight into a jsonb column that the monitoring UI
// renders. It is a separate REST ingest from the command-result path, so the
// command-result chokepoint never sees it.
describe('PUT /:id/monitoring-results — secret redaction (#2434)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('redacts secrets from agent-supplied check details before persistence', async () => {
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';

    // device lookup by agentId
    selectMock.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            { id: 'device-1', orgId: 'org-1', siteId: 'site-1' },
          ]),
        }),
      }),
    });

    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });

    const res = await buildApp().request('/agents/agent-1/monitoring-results', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        results: [{
          watchType: 'service',
          name: 'sshd',
          status: 'error',
          details: {
            lastError: `service failed to start:\n${pem}`,
            nested: { hint: `config holds:\n${pem}` },
          },
        }],
      }),
    });

    expect(res.status).toBe(200);
    expect(values).toHaveBeenCalledTimes(1);

    const inserted = values.mock.calls[0]![0] as Array<{ details: Record<string, any> }>;
    expect(inserted[0]!.details.lastError).toContain('[PRIVATE_KEY_REDACTED]');
    expect(inserted[0]!.details.nested.hint).toContain('[PRIVATE_KEY_REDACTED]');

    const serialized = JSON.stringify(inserted);
    expect(serialized).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(serialized).not.toContain('MIIBOgIBAAJBAKe0m0h');
  });
});

// The monitoring ingest opens its own short org-scoped DB context for the
// device read + insert, and runs the per-result failure-counter Redis work
// only AFTER that context has been released, so a pooled connection is never
// held idle-in-transaction across Redis round trips. The per-request result
// count is bounded before any DB or Redis work.
describe('PUT /:id/monitoring-results — DB context and per-request bounds', () => {
  // The device's failure-counter hash (`svc-mon:failures:<deviceId>`), keyed
  // by field; the route updates it in one script call.
  function recordingRedis(initial: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(initial));
    const client = {
      eval: vi.fn(async (_script: string, numKeys: number, ...rest: Array<string | number>) => {
        callOrder.push('redis:eval');
        expect(rest[0]).toBe('svc-mon:failures:device-1');
        const args = rest.slice(numKeys).map(String);
        const out: number[] = [];
        for (let i = 3; i < args.length; i += 2) {
          const field = args[i + 1]!;
          if (args[i] === 'f') {
            const next = Number(store.get(field) ?? '0') + 1;
            store.set(field, String(next));
            out.push(next);
          } else {
            out.push(Number(store.get(field) ?? '0'));
            store.delete(field);
          }
        }
        return out;
      }),
    };
    return { client, store };
  }

  function mockDeviceLookup() {
    selectMock.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            { id: 'device-1', orgId: 'org-1', siteId: 'site-1' },
          ]),
        }),
      }),
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    callOrder.length = 0;
    orgDbContexts.length = 0;
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(null);
  });

  it('opens an org-scoped context carrying the agent partner for the read + insert', async () => {
    mockDeviceLookup();
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const res = await buildApp().request('/agents/agent-1/monitoring-results', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results: [{ watchType: 'service', name: 'sshd', status: 'running' }] }),
    });

    expect(res.status).toBe(200);
    expect(orgDbContexts).toHaveLength(1);
    expect(orgDbContexts[0]).toMatchObject({
      scope: 'organization',
      orgId: 'org-1',
      accessibleOrgIds: ['org-1'],
      accessiblePartnerIds: [],
      currentPartnerId: 'partner-1',
    });
  });

  it('runs the failure-counter Redis work only after the DB context is released', async () => {
    mockDeviceLookup();
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    const { client, store } = recordingRedis({ 'process:nginx': '3' });
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(client as any);

    const res = await buildApp().request('/agents/agent-1/monitoring-results', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        results: [
          { watchType: 'service', name: 'sshd', status: 'stopped' },
          { watchType: 'process', name: 'nginx', status: 'running' },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 2 });

    const released = callOrder.lastIndexOf('dbContext:released');
    const redisIdx = callOrder
      .map((entry, i) => (entry.startsWith('redis:') ? i : -1))
      .filter((i) => i >= 0);
    expect(released).toBeGreaterThanOrEqual(0);
    expect(redisIdx.length).toBeGreaterThan(0);
    expect(Math.min(...redisIdx)).toBeGreaterThan(released);

    // Same counter semantics as before: a failure increments, a recovery
    // clears the counter and reports how many failures preceded it.
    expect(store.get('service:sshd')).toBe('1');
    expect(store.has('process:nginx')).toBe(false);

    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).toHaveBeenCalledWith(
      'monitoring.check_failed',
      'org-1',
      { deviceId: 'device-1', name: 'sshd', watchType: 'service', status: 'stopped', consecutiveFailures: 1 },
      'agent-monitoring',
      { siteId: 'site-1' },
    );
    expect(publishEvent).toHaveBeenCalledWith(
      'monitoring.check_recovered',
      'org-1',
      { deviceId: 'device-1', name: 'nginx', watchType: 'process', previousFailures: 3 },
      'agent-monitoring',
      { siteId: 'site-1' },
    );
  });

  it('refuses a batch above the per-request result cap before any DB or Redis work', async () => {
    const { client } = recordingRedis();
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(client as any);

    const results = Array.from({ length: 1001 }, (_, i) => ({
      watchType: 'service',
      name: `n${i}`,
      status: 'stopped',
    }));
    const res = await buildApp().request('/agents/agent-1/monitoring-results', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results }),
    });

    expect(res.status).toBe(413);
    expect(selectMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(callOrder.filter((e) => e.startsWith('redis:'))).toEqual([]);
  });

  it('still accepts a batch at the per-request result cap', async () => {
    mockDeviceLookup();
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });

    const results = Array.from({ length: 1000 }, (_, i) => ({
      watchType: 'process',
      name: `n${i}`,
      status: 'running',
    }));
    const res = await buildApp().request('/agents/agent-1/monitoring-results', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1000 });
    expect(values).toHaveBeenCalledTimes(1);
  });
});

// Monitoring results are bounded by what the device is configured to watch:
// the main agent credential only, a per-element schema, results only for
// configured watches, one failure-counter hash per device with a field cap,
// and a cap on events per request.
describe('PUT /:id/monitoring-results — configured watches and per-device bounds', () => {
  function hashRedis(initial: Record<string, Record<string, string>> = {}) {
    const hashes = new Map<string, Map<string, string>>(
      Object.entries(initial).map(([k, v]) => [k, new Map(Object.entries(v))]),
    );
    const keysTouched = new Set<string>();
    const client = {
      eval: vi.fn(async (_script: string, numKeys: number, ...rest: Array<string | number>) => {
        const key = String(rest[0]);
        const args = rest.slice(numKeys).map(String);
        keysTouched.add(key);
        const cap = Number(args[0]);
        const h = hashes.get(key) ?? new Map<string, string>();
        hashes.set(key, h);
        const out: number[] = [];
        for (let i = 3; i < args.length; i += 2) {
          const op = args[i]!;
          const field = args[i + 1]!;
          if (op === 'f') {
            if (h.has(field) || h.size < cap) {
              const next = Number(h.get(field) ?? '0') + 1;
              h.set(field, String(next));
              out.push(next);
            } else {
              out.push(-1);
            }
          } else {
            const prev = Number(h.get(field) ?? '0');
            h.delete(field);
            out.push(prev);
          }
        }
        return out;
      }),
      pipeline: vi.fn(() => {
        throw new Error('per-name pipeline keys are not used');
      }),
      incr: vi.fn(),
      expire: vi.fn(),
      get: vi.fn(),
      del: vi.fn(),
    };
    return { client, hashes, keysTouched };
  }

  function mockDeviceLookup() {
    selectMock.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            { id: 'device-1', orgId: 'org-1', siteId: 'site-1' },
          ]),
        }),
      }),
    });
  }

  async function configureWatches(watches: Array<{ watch_type: 'service' | 'process'; name: string }> | null) {
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildMonitoringConfigUpdate).mockResolvedValue(
      watches === null
        ? null
        : {
            check_interval_seconds: 60,
            watches: watches.map((w) => ({
              ...w,
              alert_on_stop: true,
              alert_after_consecutive_failures: 2,
              auto_restart: false,
              max_restart_attempts: 3,
              restart_cooldown_seconds: 300,
            })),
          } as any,
    );
  }

  function put(body: unknown, agentOverrides: Record<string, unknown> = {}) {
    return buildApp(agentOverrides).request('/agents/agent-1/monitoring-results', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    // No queued answers carry over from one test to the next.
    selectMock.mockReset();
    insertMock.mockReset();
    updateMock.mockReset();
    callOrder.length = 0;
    orgDbContexts.length = 0;
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(null);
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildMonitoringConfigUpdate).mockResolvedValue(undefined as any);
  });

  it('refuses a watchdog credential before any DB work', async () => {
    const res = await put({ results: [{ watchType: 'service', name: 'sshd', status: 'stopped' }] }, { role: 'watchdog' });
    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('drops an element whose name exceeds the column instead of failing the batch', async () => {
    mockDeviceLookup();
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });

    const res = await put({
      results: [
        { watchType: 'service', name: 'x'.repeat(256), status: 'stopped' },
        { watchType: 'service', name: 'sshd', status: 'running', cpuPercent: 1.5 },
      ],
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 1, dropped: 1 });
    const inserted = values.mock.calls[0]![0] as Array<{ name: string }>;
    expect(inserted.map((r) => r.name)).toEqual(['sshd']);
  });

  it('drops elements with out-of-range numbers and keeps an oversized details object cut to the cap', async () => {
    mockDeviceLookup();
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });

    const res = await put({
      results: [
        { watchType: 'process', name: 'a', status: 'running', pid: -5 },
        { watchType: 'process', name: 'b', status: 'running', memoryMb: Number.MAX_VALUE },
        { watchType: 'process', name: 'c', status: 'error', details: { blob: 'y'.repeat(20_000) } },
        { watchType: 'process', name: 'd', status: 'running', pid: 4321 },
      ],
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 2, dropped: 2 });
    const inserted = values.mock.calls[0]![0] as Array<{ name: string; details: Record<string, unknown> | null }>;
    expect(inserted.map((r) => r.name)).toEqual(['c', 'd']);
    expect(inserted[0]!.details).toMatchObject({ truncated: true });
    expect(Buffer.byteLength(JSON.stringify(inserted[0]!.details), 'utf-8')).toBeLessThanOrEqual(2048);
  });

  function mockLatestRows(rows: Array<{ id: string; watchType: string; name: string; status?: string; timestamp: Date }>) {
    selectMock.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockResolvedValue(rows),
        }),
      }),
    });
  }

  it('replaces the latest row of a watch whose previous result is newer than the minimum interval, instead of adding a row', async () => {
    await configureWatches([{ watch_type: 'service', name: 'sshd' }, { watch_type: 'service', name: 'cron' }]);
    mockDeviceLookup();
    mockLatestRows([
      { id: 'row-sshd', watchType: 'service', name: 'sshd', timestamp: new Date(Date.now() - 2_000) },
      { id: 'row-cron', watchType: 'service', name: 'cron', timestamp: new Date(Date.now() - 120_000) },
    ]);
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });
    const set = vi.fn((_values: Record<string, unknown>) => ({ where: vi.fn().mockResolvedValue(undefined) }));
    updateMock.mockReturnValue({ set });

    const res = await put({
      results: [
        { watchType: 'service', name: 'sshd', status: 'stopped' },
        { watchType: 'service', name: 'cron', status: 'running' },
      ],
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 2 });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]![0]).toMatchObject({ status: 'stopped' });
    const inserted = values.mock.calls[0]![0] as Array<{ name: string }>;
    expect(inserted.map((r) => r.name)).toEqual(['cron']);
  });

  it('keeps the replaced row dated at its first reading, so a run of close results cannot keep one row alive', async () => {
    await configureWatches([{ watch_type: 'service', name: 'sshd' }]);
    mockDeviceLookup();
    const firstReading = new Date(Date.now() - 2_000);
    mockLatestRows([{ id: 'row-sshd', watchType: 'service', name: 'sshd', status: 'stopped', timestamp: firstReading }]);
    const set = vi.fn((_values: Record<string, unknown>) => ({ where: vi.fn().mockResolvedValue(undefined) }));
    updateMock.mockReturnValue({ set });

    const res = await put({ results: [{ watchType: 'service', name: 'sshd', status: 'stopped' }] });

    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]![0]).toMatchObject({ status: 'stopped' });
    expect(set.mock.calls[0]![0]).not.toHaveProperty('timestamp');
  });

  it('dates a replaced row at the new reading when the status changed, so a reader polling by time sees the change', async () => {
    await configureWatches([{ watch_type: 'service', name: 'sshd' }]);
    mockDeviceLookup();
    const firstReading = new Date(Date.now() - 2_000);
    mockLatestRows([{ id: 'row-sshd', watchType: 'service', name: 'sshd', status: 'running', timestamp: firstReading }]);
    const set = vi.fn((_values: Record<string, unknown>) => ({ where: vi.fn().mockResolvedValue(undefined) }));
    updateMock.mockReturnValue({ set });

    const res = await put({ results: [{ watchType: 'service', name: 'sshd', status: 'stopped' }] });

    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledTimes(1);
    const written = set.mock.calls[0]![0] as { status: string; timestamp?: Date };
    expect(written.status).toBe('stopped');
    expect(written.timestamp).toBeInstanceOf(Date);
    expect(written.timestamp!.getTime()).toBeGreaterThan(firstReading.getTime());
  });

  it('serializes one device\'s reports: the device lock is taken in the org transaction before the latest rows are read', async () => {
    await configureWatches([{ watch_type: 'service', name: 'sshd' }]);
    mockDeviceLookup();
    const order: string[] = [];
    executeMock.mockImplementationOnce(async () => {
      order.push(`execute:${callOrder.filter((e) => e === 'savepoint').length}`);
      return [];
    });
    selectMock.mockImplementationOnce(() => {
      order.push('latest');
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue([]) }),
        }),
      };
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const res = await put({ results: [{ watchType: 'service', name: 'sshd', status: 'stopped' }] });

    expect(res.status).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(1);
    const query = new PgDialect().sqlToQuery(executeMock.mock.calls[0]![0] as SQL);
    expect(query.sql).toContain('pg_advisory_xact_lock(hashtextextended(');
    expect(query.params).toContain('svc-mon-results:device-1');
    expect(order[0]).toMatch(/^execute:/);
    expect(order[1]).toBe('latest');
  });

  it('keeps results unfiltered and answers 200 when the watch-set resolver throws', async () => {
    const helpers = await import('./helpers');
    vi.mocked(helpers.buildMonitoringConfigUpdate).mockRejectedValue(new Error('policy read failed'));
    mockDeviceLookup();
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await put({ results: [{ watchType: 'service', name: 'anything', status: 'running' }] });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ accepted: 1 });
      expect((values.mock.calls[0]![0] as Array<{ name: string }>).map((r) => r.name)).toEqual(['anything']);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps results unfiltered and answers 200 when the watch-set resolver returns nothing', async () => {
    await configureWatches(null);
    mockDeviceLookup();
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });

    const res = await put({ results: [{ watchType: 'process', name: 'nginx', status: 'running' }] });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 1 });
    expect((values.mock.calls[0]![0] as Array<{ name: string }>).map((r) => r.name)).toEqual(['nginx']);
  });

  it('stores only results for watches the device is configured to watch, under the configured name', async () => {
    await configureWatches([
      { watch_type: 'service', name: 'Spooler' },
      { watch_type: 'process', name: 'nginx' },
    ]);
    mockDeviceLookup();
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });

    const res = await put({
      results: [
        { watchType: 'service', name: 'spooler', status: 'stopped' },
        { watchType: 'process', name: 'nginx', status: 'running' },
        { watchType: 'service', name: 'not-configured-1', status: 'stopped' },
        { watchType: 'process', name: 'Spooler', status: 'stopped' },
      ],
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 2, dropped: 2 });
    const inserted = values.mock.calls[0]![0] as Array<{ name: string; watchType: string }>;
    expect(inserted.map((r) => `${r.watchType}:${r.name}`)).toEqual(['service:Spooler', 'process:nginx']);
  });

  it('stores nothing and opens no Redis work when the device watches nothing', async () => {
    await configureWatches([]);
    mockDeviceLookup();
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    const { client } = hashRedis();
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(client as any);

    const res = await put({
      results: Array.from({ length: 50 }, (_, i) => ({ watchType: 'service', name: `svc-${i}`, status: 'stopped' })),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 0, dropped: 50 });
    expect(insertMock).not.toHaveBeenCalled();
    expect(client.eval).not.toHaveBeenCalled();
    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('keeps one result per configured watch from a batch that repeats it', async () => {
    await configureWatches([{ watch_type: 'service', name: 'sshd' }]);
    mockDeviceLookup();
    const values = vi.fn().mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values });

    const res = await put({
      results: Array.from({ length: 20 }, () => ({ watchType: 'service', name: 'sshd', status: 'stopped' })),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 1, dropped: 19 });
    expect((values.mock.calls[0]![0] as unknown[]).length).toBe(1);
  });

  it('keeps failure counters in one hash per device and never past the field cap', async () => {
    const { MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE } = await import('./heartbeat');
    expect(MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE).toBeGreaterThan(0);
    const full: Record<string, string> = {};
    for (let i = 0; i < MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE; i++) full[`service:old-${i}`] = '1';
    const { client, hashes, keysTouched } = hashRedis({ 'svc-mon:failures:device-1': full });
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(client as any);
    mockDeviceLookup();
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const res = await put({
      results: [
        { watchType: 'service', name: 'old-1', status: 'stopped' },
        { watchType: 'service', name: 'brand-new', status: 'stopped' },
      ],
    });

    expect(res.status).toBe(200);
    expect([...keysTouched]).toEqual(['svc-mon:failures:device-1']);
    const h = hashes.get('svc-mon:failures:device-1')!;
    expect(h.size).toBe(MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE);
    expect(h.get('service:old-1')).toBe('2');
    expect(h.has('service:brand-new')).toBe(false);

    const { publishEvent } = await import('../../services/eventBus');
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledWith(
      'monitoring.check_failed',
      'org-1',
      { deviceId: 'device-1', name: 'old-1', watchType: 'service', status: 'stopped', consecutiveFailures: 2 },
      'agent-monitoring',
      { siteId: 'site-1' },
    );
  });

  it('publishes at most the per-request event cap', async () => {
    const { MAX_MONITORING_EVENTS_PER_REQUEST } = await import('./heartbeat');
    expect(MAX_MONITORING_EVENTS_PER_REQUEST).toBeGreaterThan(0);
    const { client } = hashRedis();
    const { getRedis } = await import('../../services/redis');
    vi.mocked(getRedis).mockReturnValue(client as any);
    mockDeviceLookup();
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const res = await put({
      results: Array.from({ length: MAX_MONITORING_EVENTS_PER_REQUEST + 40 }, (_, i) => ({
        watchType: 'service', name: `svc-${i}`, status: 'stopped',
      })),
    });

    expect(res.status).toBe(200);
    const { publishEvent } = await import('../../services/eventBus');
    expect(vi.mocked(publishEvent).mock.calls.length).toBe(MAX_MONITORING_EVENTS_PER_REQUEST);
  });
});

// #3986 Layer 4 — the MINIMAL DRAIN BEAT. Being on the drain ROUTE allowlist is
// not the same as being harmless: the normal heartbeat both INGESTS (metrics,
// IP history, OneDrive state, threshold-scan command creation, audit events)
// and CONFIGURES (configUpdate, three upgrade targets, manifest trust keys +
// delegations, renewCert, rotateToken). A removed machine must get none of it.
describe('POST /agents/:id/heartbeat — device-remove uninstall drain (#3986)', () => {
  const claimedAt = new Date('2026-08-25T00:00:00.000Z');
  const uninstallCommand = {
    id: 'cmd-uninstall',
    type: 'self_uninstall',
    deviceId: 'device-1',
    payload: { removeConfig: true },
    executedAt: claimedAt,
  };

  // A heartbeat body that would exercise EVERY ingest branch of the normal
  // path, so "nothing was written" is a real assertion rather than a
  // consequence of an empty payload.
  const richHeartbeatBody = {
    agentVersion: '0.65.10',
    hostname: 'renamed-host',
    osVersion: 'Ubuntu 24.04',
    metrics: {
      cpuPercent: 99,
      ramPercent: 99,
      ramUsedMb: 4096,
      diskPercent: 99,
      diskUsedGb: 500,
    },
    ipHistoryUpdate: { deviceId: 'device-1', currentIPs: ['10.0.0.9'] },
    onedriveDeviceState: {
      signedIn: true,
      filesOnDemandOn: true,
      kfmFolderStates: {},
      mountedLibraries: [],
      entitledLibraries: [],
      signedInUpns: ['user@example.com'],
      driftEntries: [],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    getActiveTrustKeysetMock.mockReset();
    getActiveManifestKeyDelegationsMock.mockReset();
    // Deliberately armed with values the normal path WOULD return, so a
    // regression that falls through to it produces a loudly non-empty body.
    getActiveTrustKeysetMock.mockResolvedValue([
      { keyId: 'k-1', publicKeyB64: 'AAA=', validFrom: '2026-01-01T00:00:00.000Z' },
    ]);
    getActiveManifestKeyDelegationsMock.mockResolvedValue([{ keyId: 'k-1' }]);
    // A VALID device row for every select, so a regression that falls through
    // to the normal path actually runs it end-to-end (ingest writes, upgrade
    // resolution, config build) instead of bailing out at a 404 and passing
    // the "wrote nothing" assertions by accident.
    selectMock.mockReturnValue(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    claimPendingCommandsForDeviceMock.mockResolvedValue([]);
  });

  async function drainBeat(body: unknown = richHeartbeatBody) {
    return buildDeviceDrainApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-breeze-agent-session': 'AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA' },
      body: JSON.stringify(body),
    });
  }

  it('returns only self_uninstall — no config, upgrades, trust keys or rotation — in a drain heartbeat', async () => {
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([uninstallCommand]);

    const resp = await drainBeat();

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;

    // The uninstall IS delivered — that is the entire point of the window.
    expect((body.commands as Array<{ id: string; type: string }>).map((cmd) => cmd.type)).toEqual([
      'self_uninstall',
    ]);

    // ...and the response carries NOTHING the Go agent would act on. Asserted
    // as an exact key set, not key-by-key: a future field added to the normal
    // response must not be able to leak in unnoticed.
    expect(Object.keys(body)).toEqual(['commands', 'containment']);
    expect(body.containment).toEqual({ networkIsolation: null });
  });

  it('claims with the derived self_uninstall allowlist and nothing wider', async () => {
    await drainBeat();

    expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledTimes(1);
    expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledWith({ deviceId: 'device-1', agentId: 'agent-1', installIncarnation: 1, agentSessionId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa' }, 10, 'agent', [
      'self_uninstall',
    ]);
  });

  it('writes NOTHING: no device update, no metrics/OneDrive insert, no audit event', async () => {
    await drainBeat();

    // No devices UPDATE — which is what keeps the machine reading as "Removed"
    // in the UI (no status flip back to online, no lastSeenAt bump).
    expect(updateMock).not.toHaveBeenCalled();
    // No device_metrics row, no onedrive_device_state upsert, no agent_logs.
    expect(insertMock).not.toHaveBeenCalled();

    const { writeAuditEvent } = await import('../../services/auditEvents');
    expect(writeAuditEvent).not.toHaveBeenCalled();

    const { processDeviceIPHistoryUpdate } = await import('../../services/deviceIpHistory');
    expect(processDeviceIPHistoryUpdate).not.toHaveBeenCalled();
  });

  it('creates no threshold filesystem-analysis command from a 99%-full disk', async () => {
    await drainBeat();

    const { maybeQueueThresholdFilesystemAnalysis } = await import('./helpers');
    expect(maybeQueueThresholdFilesystemAnalysis).not.toHaveBeenCalled();
  });

  it('resolves no upgrade target, no update policy and no manifest trust material', async () => {
    await drainBeat();

    const { getOrgAgentUpdateConfig, resolvePinnedUpgradeTarget } = await import('./helpers');
    expect(getOrgAgentUpdateConfig).not.toHaveBeenCalled();
    expect(resolvePinnedUpgradeTarget).not.toHaveBeenCalled();
    expect(getActiveTrustKeysetMock).not.toHaveBeenCalled();
    expect(getActiveManifestKeyDelegationsMock).not.toHaveBeenCalled();
  });

  it('builds no policy config (event log, monitoring, PAM, patch source, OneDrive, policy probe, helper)', async () => {
    await drainBeat();

    const helpers = await import('./helpers');
    expect(helpers.buildEventLogConfigUpdate).not.toHaveBeenCalled();
    expect(helpers.buildMonitoringConfigUpdate).not.toHaveBeenCalled();
    expect(helpers.buildPamConfigUpdate).not.toHaveBeenCalled();
    expect(helpers.buildPatchSourceConfigUpdate).not.toHaveBeenCalled();
    expect(helpers.buildOnedriveHelperConfigUpdate).not.toHaveBeenCalled();
    expect(helpers.loadOnedriveHelperConfigPlan).not.toHaveBeenCalled();
    expect(helpers.buildPolicyProbeConfigUpdate).not.toHaveBeenCalled();
    expect(helpers.buildHelperConfigUpdate).not.toHaveBeenCalled();
  });

  it('never reads the devices row at all during a drain beat', async () => {
    await drainBeat();

    expect(selectMock).not.toHaveBeenCalled();
  });

  it('still returns 200 with an empty command list when nothing is queued yet', async () => {
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([]);

    const resp = await drainBeat();

    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ commands: [], containment: { networkIsolation: null } });
  });

  // #8318 D-1a: a removed device that is parked keeps the parked signal, so
  // its agent does not read the minimal beat as an assignment and resume
  // loops every route of which is refused. A regular device's drain beat
  // never carries it (exact key set above).
  it('a parked device in the drain window keeps `parked: true`', async () => {
    const resp = await buildDeviceDrainApp({ isPreAssignment: true }).request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(richHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ commands: [], containment: { networkIsolation: null }, parked: true });
  });

  it('a TENANT drain still gets the full heartbeat (the minimal branch is device-scoped only)', async () => {
    // Guards the branch condition: keying the minimal beat on `tenantDraining`
    // would silently strip config/upgrades from every machine of a customer
    // that is merely offboarding and still paying.
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildDrainingApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toContain('configUpdate');
    expect(Object.keys(body)).toContain('manifestTrustKeys');
  });

  it('a TENANT drain does NOT get a rotateToken signal (#3997 — the mint route would refuse it)', async () => {
    // `rotate-token` is off the tenant drain surface as of #3997, so asking
    // for a rotation here would make every agent in the offboarding tenant
    // attempt a mint it cannot complete on every beat for the whole 72h window.
    // The device row is arranged to make the signal MAXIMALLY due (no watchdog
    // token hash, which alone satisfies the rotateToken condition), so this
    // asserts the drain suppression and not merely an unmet age threshold.
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          watchdogTokenHash: null,
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildDrainingApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.rotateToken).toBeUndefined();
  });

  it('an ACTIVE tenant with the same device row DOES get rotateToken (positive control for the suppression above)', async () => {
    // Without this, the assertion above would also pass if `rotateToken` were
    // simply never emitted — proving nothing about the drain condition.
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'hash',
          watchdogTokenHash: null,
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.rotateToken).toBe(true);
  });

  // Characterisation of the main beat's credential signals, pinned across the
  // extraction into heartbeatCredentialMaintenance.ts (the parked beat shares it).
  function deviceRow(overrides: Record<string, unknown>) {
    return {
      id: 'device-1',
      orgId: 'org-1',
      siteId: 'site-1',
      hostname: 'host-1',
      osType: 'linux',
      architecture: 'amd64',
      agentVersion: '0.65.10',
      agentTokenHash: 'hash',
      watchdogTokenHash: 'watchdog-hash',
      tokenIssuedAt: new Date(),
      ...overrides,
    };
  }

  it('an ACTIVE tenant past two thirds of its certificate lifetime gets renewCert', async () => {
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow({
      mtlsCertIssuedAt: new Date(Date.now() - 80 * 3_600_000),
      mtlsCertExpiresAt: new Date(Date.now() + 10 * 3_600_000),
    })]));
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.renewCert).toBe(true);
    expect(body.rotateToken).toBeUndefined();
    expect(body.confirmTokenRotation).toBeUndefined();
  });

  it('a live staged rotation suppresses a new rotateToken on the main beat', async () => {
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow({
      watchdogTokenHash: null,
      pendingTokenHash: 'pending-hash',
      pendingTokenExpiresAt: new Date(Date.now() + 3_600_000),
    })]));
    selectMock.mockReturnValue(selectChainResolving([]));

    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.rotateToken).toBeUndefined();
    expect(body.confirmTokenRotation).toBeUndefined();
    expect(body.renewCert).toBeUndefined();
  });
});

// #2773 — the heartbeat's IMPLICIT promotion must promote the hash the caller
// authenticated with (agent.authTokenHash), never the handler's own re-read of
// `pendingTokenHash`. The pure decision is covered in
// heartbeatTokenRotation.test.ts; this pins the route wiring.
describe('POST /agents/:id/heartbeat implicit pending-rotation promotion (#2773)', () => {
  function buildPendingPresentedApp(): Hono {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', {
        installIncarnation: 1,
        deviceId: 'device-1',
        agentId: 'agent-1',
        orgId: 'org-1',
        partnerId: 'partner-1',
        siteId: 'site-1',
        role: 'agent',
        authTokenHash: 'presented-hash',
      });
      c.set('agentPendingTokenPresented', true);
      await next();
    });
    app.route('/agents', heartbeatRoutes);
    return app;
  }

  function stubDeviceRow(pendingTokenHash: string) {
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'linux',
          architecture: 'amd64',
          agentVersion: '0.65.10',
          agentTokenHash: 'current-hash',
          watchdogTokenHash: 'watchdog-hash',
          helperTokenHash: 'helper-hash',
          pendingTokenHash,
          pendingWatchdogTokenHash: 'pending-watchdog-hash',
          pendingHelperTokenHash: 'pending-helper-hash',
          pendingTokenExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
          tokenIssuedAt: new Date(),
        },
      ]),
    );
    selectMock.mockReturnValue(selectChainResolving([]));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    updateMock.mockReset();
    insertMock.mockReset();
    getActiveTrustKeysetMock.mockReset();
    getActiveManifestKeyDelegationsMock.mockReset();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    getActiveManifestKeyDelegationsMock.mockResolvedValue([]);
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    promotePendingAgentCredentialsMock.mockReset();
    promotePendingAgentCredentialsMock.mockResolvedValue(true);
  });

  it('promotes the presented hash when it is still the staged hash', async () => {
    stubDeviceRow('presented-hash');

    const resp = await buildPendingPresentedApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    expect(promotePendingAgentCredentialsMock).toHaveBeenCalledTimes(1);
    expect(promotePendingAgentCredentialsMock.mock.calls[0]![0]).toMatchObject({
      agent: expect.objectContaining({ deviceId: 'device-1' }),
      pendingTokenHash: 'presented-hash',
      expectedAgentTokenHash: 'current-hash',
    });
  });

  it('does not promote a set re-staged after the caller authenticated', async () => {
    // agentAuth matched the presented token against ITS read of the row; this
    // handler's re-read shows a different staged hash. Promoting that one would
    // make current a credential the endpoint never presented.
    stubDeviceRow('restaged-hash');

    const resp = await buildPendingPresentedApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    expect(promotePendingAgentCredentialsMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
// #3207 W5 — scheduled-restart status denormalized from the heartbeat
// ---------------------------------------------------------------------

describe('POST /agents/:id/heartbeat — reboot status (#3207 W5)', () => {
  const SCHEDULED_AT = '2026-09-02T13:00:00.000Z';
  const DEADLINE = '2026-09-02T16:00:00.000Z';

  function arrange(deviceOverrides: Record<string, unknown> = {}) {
    vi.clearAllMocks();
    selectMock.mockReturnValueOnce(
      selectChainResolving([
        {
          id: 'device-1',
          orgId: 'org-1',
          siteId: 'site-1',
          hostname: 'host-1',
          osType: 'windows',
          osVersion: 'Microsoft Windows 11 Pro',
          osBuild: null,
          architecture: 'amd64',
          agentVersion: '0.65.10',
          deviceRole: 'workstation',
          deviceRoleSource: 'auto',
          agentTokenHash: 'hash',
          tokenIssuedAt: new Date(),
          // A device with nothing scheduled — the steady state for most of a
          // fleet. Overridden below by the tests that need a live schedule.
          rebootScheduledAt: null,
          rebootDeadline: null,
          rebootSource: null,
          rebootDeferralsUsed: null,
          rebootMaxDeferrals: null,
          ...deviceOverrides,
        },
      ]),
    );
    const setSpy = vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    selectMock.mockReturnValue(selectChainResolving([]));
    return setSpy;
  }

  async function beat(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, ...body }),
    });
  }

  function updateArgOf(setSpy: ReturnType<typeof arrange>) {
    return (setSpy.mock.calls as any[])[0]?.[0] as Record<string, unknown>;
  }

  const LIVE_SCHEDULE = {
    rebootScheduledAt: new Date(SCHEDULED_AT),
    rebootDeadline: new Date(DEADLINE),
    rebootSource: 'patch_job',
    rebootDeferralsUsed: 1,
    rebootMaxDeferrals: 3,
  };

  it('persists the reboot snapshot the agent reports', async () => {
    const setSpy = arrange();
    const resp = await beat({
      pendingReboot: true,
      rebootStatus: {
        scheduledAt: SCHEDULED_AT,
        deadline: DEADLINE,
        source: 'patch_job',
        deferralsUsed: 1,
        maxDeferrals: 3,
      },
    });

    expect(resp.status).toBe(200);
    const updateArg = updateArgOf(setSpy);
    expect(updateArg.rebootScheduledAt).toEqual(new Date(SCHEDULED_AT));
    expect(updateArg.rebootDeadline).toEqual(new Date(DEADLINE));
    expect(updateArg.rebootSource).toBe('patch_job');
    expect(updateArg.rebootDeferralsUsed).toBe(1);
    expect(updateArg.rebootMaxDeferrals).toBe(3);
  });

  it('persists maxDeferrals=0 so the console can say "cannot be postponed"', async () => {
    // 0 and NULL mean different things: 0 is "this restart has no deferral
    // budget", NULL is "this agent predates deferral reporting". A falsy-guard
    // regression here would collapse the two and the badge would silently stop
    // distinguishing them.
    const setSpy = arrange();
    await beat({
      rebootStatus: {
        scheduledAt: SCHEDULED_AT,
        source: 'maintenance_window',
        deferralsUsed: 0,
        maxDeferrals: 0,
      },
    });

    const updateArg = updateArgOf(setSpy);
    expect(updateArg.rebootDeferralsUsed).toBe(0);
    expect(updateArg.rebootMaxDeferrals).toBe(0);
  });

  it('leaves stored values alone when rebootStatus is absent (old agent)', async () => {
    // Absent must mean "no news", not "cancelled" — otherwise every pre-#3207
    // agent in the fleet wipes the console's view on its next heartbeat.
    const setSpy = arrange(LIVE_SCHEDULE);
    await beat({ pendingReboot: true });

    const updateArg = updateArgOf(setSpy);
    expect(Object.hasOwn(updateArg, 'rebootScheduledAt')).toBe(false);
    expect(Object.hasOwn(updateArg, 'rebootDeadline')).toBe(false);
    expect(Object.hasOwn(updateArg, 'rebootSource')).toBe(false);
    expect(Object.hasOwn(updateArg, 'rebootDeferralsUsed')).toBe(false);
    expect(Object.hasOwn(updateArg, 'rebootMaxDeferrals')).toBe(false);
  });

  it('clears the stored schedule when the agent reports rebootStatus: null', async () => {
    // An explicit null IS news: the restart was cancelled, or it already fired.
    const setSpy = arrange(LIVE_SCHEDULE);
    await beat({ rebootStatus: null });

    const updateArg = updateArgOf(setSpy);
    expect(updateArg.rebootScheduledAt).toBeNull();
    expect(updateArg.rebootDeadline).toBeNull();
    expect(updateArg.rebootSource).toBeNull();
    expect(updateArg.rebootDeferralsUsed).toBeNull();
    expect(updateArg.rebootMaxDeferrals).toBeNull();
  });

  it('does not touch the reboot columns when null is reported and nothing was stored', async () => {
    // The steady state for most of a fleet: no restart scheduled, so the agent
    // reports null on every beat forever. Writing five NULLs over five NULLs on
    // every heartbeat from every device is pure SET-list noise.
    const setSpy = arrange();
    await beat({ rebootStatus: null });

    const updateArg = updateArgOf(setSpy);
    expect(Object.hasOwn(updateArg, 'rebootScheduledAt')).toBe(false);
    expect(Object.hasOwn(updateArg, 'rebootMaxDeferrals')).toBe(false);
    // The rest of the heartbeat still landed.
    expect(updateArg.status).toBe('online');
  });

  it('stores NULLs for the optional members an agent omits', async () => {
    const setSpy = arrange(LIVE_SCHEDULE);
    await beat({ rebootStatus: { scheduledAt: SCHEDULED_AT } });

    const updateArg = updateArgOf(setSpy);
    expect(updateArg.rebootScheduledAt).toEqual(new Date(SCHEDULED_AT));
    expect(updateArg.rebootDeadline).toBeNull();
    expect(updateArg.rebootSource).toBeNull();
    expect(updateArg.rebootDeferralsUsed).toBeNull();
    expect(updateArg.rebootMaxDeferrals).toBeNull();
  });

  // #10190 W05 — the restart decision the person made on the device.
  it('hands lastUserAction to the restart-decision audit with the snapshot counters', async () => {
    arrange();
    const lastUserAction = { action: 'postponed', atUnixMs: 1_788_349_000_000, renderer: 'assist' };
    const resp = await beat({
      rebootStatus: {
        scheduledAt: SCHEDULED_AT,
        deadline: DEADLINE,
        source: 'patch_job',
        deferralsUsed: 2,
        maxDeferrals: 3,
        lastUserAction,
      },
    });

    expect(resp.status).toBe(200);
    expect(recordRebootUserActionMock).toHaveBeenCalledTimes(1);
    const [deviceId, orgId, action, context] = recordRebootUserActionMock.mock.calls[0]! as unknown as [
      string, string, unknown, Record<string, unknown>,
    ];
    // The authenticated device and its org, never a body-supplied identity.
    expect(deviceId).toBe('device-1');
    expect(orgId).toBe('org-1');
    expect(action).toEqual(lastUserAction);
    expect(context).toMatchObject({ scheduledAt: SCHEDULED_AT, deferralsUsed: 2, maxDeferrals: 3, agentId: 'device-1' });
    expect(context.c).toBeDefined();
    expect(noteRebootUserActionDroppedMock).not.toHaveBeenCalled();
  });

  it("attributes the restart-decision audit to the device row's org", async () => {
    // The row's org (the org transaction's), never the token's cached org:
    // after an org move the audit must land in the device's current tenant.
    arrange({ orgId: 'org-2' });
    await beat({
      rebootStatus: {
        scheduledAt: SCHEDULED_AT,
        lastUserAction: { action: 'postponed', atUnixMs: 1_788_349_000_000, renderer: 'assist' },
      },
    });
    expect(recordRebootUserActionMock).toHaveBeenCalledTimes(1);
    expect((recordRebootUserActionMock.mock.calls[0] as unknown[])[1]).toBe('org-2');
  });

  it('does not hold the heartbeat response on the restart-decision audit', async () => {
    arrange();
    recordRebootUserActionMock.mockReturnValueOnce(new Promise(() => {}));
    const resp = await beat({
      rebootStatus: {
        scheduledAt: SCHEDULED_AT,
        lastUserAction: { action: 'restart_now', atUnixMs: 1_788_349_000_000, renderer: 'assist' },
      },
    });
    expect(resp.status).toBe(200);
  });

  it('checks for a dropped lastUserAction when a schedule arrives without one', async () => {
    arrange();
    await beat({ rebootStatus: { scheduledAt: SCHEDULED_AT, deferralsUsed: 1, maxDeferrals: 3 } });
    expect(noteRebootUserActionDroppedMock).toHaveBeenCalledTimes(1);
    const [deviceId, raw, parsed] = noteRebootUserActionDroppedMock.mock.calls[0] as unknown as [string, any, unknown];
    expect(deviceId).toBe('device-1');
    expect(raw.rebootStatus.scheduledAt).toBe(SCHEDULED_AT);
    expect(parsed).toBeUndefined();
  });

  it('does not call the restart-decision audit when there is no lastUserAction', async () => {
    arrange();
    await beat({ rebootStatus: { scheduledAt: SCHEDULED_AT, deferralsUsed: 0, maxDeferrals: 3 } });
    await beat({ rebootStatus: null });
    await beat({ pendingReboot: true });
    expect(recordRebootUserActionMock).not.toHaveBeenCalled();
  });

  it('a failing restart-decision audit does not fail the heartbeat', async () => {
    const setSpy = arrange();
    recordRebootUserActionMock.mockRejectedValueOnce(new Error('audit path exploded'));
    const resp = await beat({
      rebootStatus: {
        scheduledAt: SCHEDULED_AT,
        lastUserAction: { action: 'restart_now', atUnixMs: 1_788_349_000_000, renderer: 'native' },
      },
    });
    expect(resp.status).toBe(200);
    // The schedule itself still landed.
    expect(updateArgOf(setSpy).rebootScheduledAt).toEqual(new Date(SCHEDULED_AT));
    // The lastUserAction member is an audit input, never a device column.
    expect(Object.hasOwn(updateArgOf(setSpy), 'lastUserAction')).toBe(false);
  });

  // #12833 — a pending restart the agent dropped instead of performing.
  it('hands rebootDropped to its audit and stores nothing on the device row', async () => {
    const setSpy = arrange({ orgId: 'org-2' });
    const rebootDropped = { reason: 'expired', scheduledAt: SCHEDULED_AT, atUnixMs: 1_788_349_000_000 };
    const resp = await beat({ rebootStatus: null, rebootDropped });
    expect(resp.status).toBe(200);
    expect(recordRebootDroppedMock).toHaveBeenCalledTimes(1);
    const [deviceId, orgId, dropped, context] = recordRebootDroppedMock.mock.calls[0]! as unknown as [
      string, string, unknown, Record<string, unknown>,
    ];
    expect([deviceId, orgId, dropped]).toEqual(['device-1', 'org-2', rebootDropped]);
    expect(context).toMatchObject({ agentId: 'device-1' });
    expect(Object.hasOwn(updateArgOf(setSpy), 'rebootDropped')).toBe(false);
    await beat({ rebootStatus: null });
    expect(recordRebootDroppedMock).toHaveBeenCalledTimes(1);
  });

  // NOTE: the zod-level drops (malformed scheduledAt, out-of-range counters,
  // a source outside ^[a-z0-9_]{1,32}$) are NOT testable from here — this file
  // mocks '@hono/zod-validator' so the handler reads the raw body. They live in
  // schemas.heartbeatTolerance.test.ts, and what reaches this route once a
  // field has been dropped is exactly the "absent" case covered above.
});

// ---------------------------------------------------------------------
// Bare-metal recovery W04a — heartbeat recovery-marker check-in.
// ---------------------------------------------------------------------
describe('POST /agents/:id/heartbeat — recovery marker check-in', () => {
  const baselineDevice = {
    id: 'device-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hostname: 'host-1',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    osBuild: null,
    architecture: 'amd64',
    agentVersion: '0.65.10',
    deviceRole: 'server',
    deviceRoleSource: 'auto',
    enrolledAt: new Date('2026-01-01T00:00:00.000Z'),
    agentTokenHash: 'hash',
    tokenIssuedAt: new Date(),
    status: 'online',
  };

  const NONCE = 'a'.repeat(64);
  const RECOVERY_ID = '11111111-1111-4111-8111-111111111111';

  let recoverySetCalls: Record<string, unknown>[];
  let deviceSetCalls: Record<string, unknown>[];
  // Rows the guarded checked_in transition returns: one row = this heartbeat
  // won it; [] = a concurrent heartbeat already did.
  let transitionRows: unknown[];

  afterEach(() => {
    runAfterDbContextExitMock.mockImplementation(runAfterDbContextExitDefault);
    afterExit.length = 0;
  });

  function arrange(recoveryRows: unknown[]) {
    vi.clearAllMocks();
    getActiveTrustKeysetMock.mockResolvedValue([]);
    recoverySetCalls = [];
    deviceSetCalls = [];
    transitionRows = [{ id: RECOVERY_ID }];
    afterExit.length = 0;
    runAfterDbContextExitMock.mockImplementation((_label: string, work: () => unknown) => { afterExit.push(work); });
    vi.mocked(createReliabilityBaseline).mockResolvedValue({ id: 'baseline-1' } as Awaited<ReturnType<typeof createReliabilityBaseline>>);
    vi.mocked(enqueueDeviceReliabilityComputation).mockResolvedValue('job-1');

    selectMock
      .mockReturnValueOnce(selectChainResolving([baselineDevice])) // device lookup
      .mockReturnValueOnce(selectChainResolving(recoveryRows)); // bare_metal_recoveries lookup
    selectMock.mockReturnValue(selectChainResolving([]));

    updateMock.mockImplementation((table: unknown) => {
      if (table === bareMetalRecoveries) {
        return {
          set: vi.fn((values: Record<string, unknown>) => {
            recoverySetCalls.push(values);
            return { where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve(transitionRows)) })) };
          }),
        };
      }
      return {
        set: vi.fn((values: Record<string, unknown>) => {
          deviceSetCalls.push(values);
          return { where: vi.fn(() => whereResultWithReturning([{ id: 'device-1' }])) };
        }),
      };
    });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  }

  async function beat(body: Record<string, unknown>) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function recoveryRow(overrides: Record<string, unknown> = {}) {
    return {
      id: RECOVERY_ID, orgId: 'org-1', deviceId: 'device-1', snapshotId: 'snap-1',
      identity: 'original', status: 'rebooted', nonceHash: hashRecoveryNonce(NONCE), rebootedAt: null,
      ...overrides,
    };
  }

  async function beatWithMarker() {
    return beat({
      ...minimalHeartbeatBody,
      recoveryMarker: { recoveryId: RECOVERY_ID, nonce: NONCE },
    });
  }

  it('completes a rebooted recovery when the nonce matches and acks', async () => {
    arrange([recoveryRow()]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.recoveryMarkerAck).toBe(true);
    expect(recoverySetCalls).toHaveLength(1);
    expect(recoverySetCalls[0]!.status).toBe('checked_in');
    expect(recoverySetCalls[0]!.checkedInAt).toBeInstanceOf(Date);
    expect(deviceSetCalls[0]!.recoveredAt).toBeInstanceOf(Date);
    expect(deviceSetCalls[0]!.recoveredFromSnapshotId).toBe('snap-1');
    expect(refreshReadinessMock).toHaveBeenCalledTimes(1);
  });

  // #8318 §6.4 (review of wave 1b-1): the beat's first read is bound to the
  // authenticated id + agent_id and locked. A beat the old install sent just
  // before a reattach confirm (or an in-place re-enroll) finds 0 rows there and
  // stops BEFORE the check-in, the readiness refresh and any audit — those
  // would otherwise commit onto the new install's row.
  it('a stale beat stops at the bound read: 401, no check-in, no readiness refresh, no audit, no device write', async () => {
    arrange([recoveryRow()]);
    refreshReadinessMock.mockClear();
    const boundRead = { where: undefined as unknown, lock: undefined as unknown };
    selectMock.mockReset();
    selectMock
      .mockReturnValueOnce({
        from: vi.fn(() => ({
          where: vi.fn((condition: unknown) => {
            boundRead.where = condition;
            return {
              limit: vi.fn(() => ({
                for: vi.fn((strength: unknown) => {
                  boundRead.lock = strength;
                  return Promise.resolve([]);
                }),
              })),
            };
          }),
        })),
      })
      // ownDeviceRowChangedHands: the row now carries another agent_id.
      .mockReturnValueOnce(selectChainResolving([{ agentId: 'agent-after-reattach' }]));
    selectMock.mockReturnValue(selectChainResolving([]));
    const { writeAuditEvent } = await import('../../services/auditEvents');

    const res = await beat({ ...minimalHeartbeatBody, deviceRole: 'server', recoveryMarker: { recoveryId: RECOVERY_ID, nonce: NONCE } });

    expect(res.status).toBe(401);
    expect(await res.text()).toBe('Invalid agent credentials');
    // Bound to the authenticated device id AND agent_id (the predicate's exact
    // SQL is pinned against the real schema in agentOwnDeviceRow.test.ts; this
    // file mocks the schema), and locked.
    const { params } = new PgDialect().sqlToQuery(boundRead.where as SQL);
    expect(params).toEqual(expect.arrayContaining(['device-1', 'agent-1']));
    expect(boundRead.lock).toBe('no key update');
    expect(selectMock).toHaveBeenCalledTimes(2); // the bound read + the one re-read, nothing else
    expect(recoverySetCalls).toHaveLength(0);
    expect(deviceSetCalls).toHaveLength(0);
    expect(updateMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(refreshReadinessMock).not.toHaveBeenCalled();
    expect(vi.mocked(writeAuditEvent)).not.toHaveBeenCalled();
    expect(vi.mocked(createReliabilityBaseline)).not.toHaveBeenCalled();
  });

  it('a vanished row (bound read and re-read both empty) keeps the 404', async () => {
    arrange([recoveryRow()]);
    selectMock.mockReset();
    selectMock.mockReturnValue(selectChainResolving([]));

    const res = await beatWithMarker();

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Device not found' });
    expect(recoverySetCalls).toHaveLength(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('ignores a marker whose nonce does not match (no ack, no update, audit failure)', async () => {
    refreshReadinessMock.mockClear();
    arrange([recoveryRow({ nonceHash: hashRecoveryNonce('b'.repeat(64)) })]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.recoveryMarkerAck).toBeUndefined();
    expect(recoverySetCalls).toHaveLength(0);
    const { writeAuditEvent } = await import('../../services/auditEvents');
    const failureCall = vi.mocked(writeAuditEvent).mock.calls.find(
      (c) => (c[1] as { action?: string })?.action === 'bmr.recovery.checked_in',
    );
    expect(failureCall?.[1]).toMatchObject({ result: 'failure' });
    expect(refreshReadinessMock).not.toHaveBeenCalled();
  });

  it('ignores a marker for a recovery in a terminal failed state', async () => {
    arrange([recoveryRow({ status: 'failed' })]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect((await res.json()).recoveryMarkerAck).toBeUndefined();
    expect(recoverySetCalls).toHaveLength(0);
  });

  it('re-acks an already checked_in recovery without writing again', async () => {
    arrange([recoveryRow({ status: 'checked_in', rebootedAt: new Date() })]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect((await res.json()).recoveryMarkerAck).toBe(true);
    expect(recoverySetCalls).toHaveLength(0);
    expect(deviceSetCalls[0]?.recoveredAt).toBeUndefined();
  });

  it('ignores a marker for a recovery belonging to another device (query filters it out)', async () => {
    // The lookup filters on deviceId server-side; simulate "not found" since a
    // recovery scoped to a different device would never match this device's row.
    arrange([]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect((await res.json()).recoveryMarkerAck).toBeUndefined();
    expect(recoverySetCalls).toHaveLength(0);
  });

  it('creates a reimaged marker exactly when it wins the transition and enqueues after exit (#5876)', async () => {
    arrange([recoveryRow()]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect(createReliabilityBaseline).toHaveBeenCalledTimes(1);
    expect(createReliabilityBaseline).toHaveBeenCalledWith(expect.objectContaining({
      device: { id: 'device-1', orgId: 'org-1', deviceRole: 'server', enrolledAt: baselineDevice.enrolledAt },
      reason: 'reimaged', note: null, source: 'bare_metal_recovery', sourceRef: RECOVERY_ID,
      createdBy: null, recompute: false,
    }));
    // The marker's baselineAt is the check-in instant written on the recovery.
    const markerInput = vi.mocked(createReliabilityBaseline).mock.calls[0]![0];
    expect(markerInput.baselineAt).toBe(recoverySetCalls[0]!.checkedInAt);
    const { writeAuditEvent } = await import('../../services/auditEvents');
    const markerAudit = vi.mocked(writeAuditEvent).mock.calls.find(
      (c) => (c[1] as { action?: string })?.action === 'device.reliability.baseline_set',
    );
    expect(markerAudit?.[1]).toMatchObject({
      orgId: 'org-1', actorType: 'system', resourceType: 'device', resourceId: 'device-1', result: 'success',
      details: { baselineId: 'baseline-1', reason: 'reimaged', source: 'bare_metal_recovery', recoveryId: RECOVERY_ID },
    });
    expect(enqueueDeviceReliabilityComputation).not.toHaveBeenCalled();
    for (const work of afterExit.splice(0)) await work();
    expect(enqueueDeviceReliabilityComputation).toHaveBeenCalledWith('device-1', { dedupeKey: `bmr-${RECOVERY_ID}` });
  });

  it('creates no marker when a concurrent heartbeat already won the transition (#5876)', async () => {
    arrange([recoveryRow()]);
    transitionRows = [];

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    // Losing the race still acks: the recovery IS checked in.
    expect((await res.json()).recoveryMarkerAck).toBe(true);
    expect(createReliabilityBaseline).not.toHaveBeenCalled();
    expect(deviceSetCalls[0]?.recoveredAt).toBeUndefined();
    const { writeAuditEvent } = await import('../../services/auditEvents');
    expect(vi.mocked(writeAuditEvent).mock.calls.some(
      (c) => (c[1] as { action?: string })?.action === 'bmr.recovery.checked_in',
    )).toBe(false);
    expect(afterExit).toHaveLength(0);
  });

  it('creates no marker on an idempotent re-ack of a checked_in recovery (#5876)', async () => {
    arrange([recoveryRow({ status: 'checked_in', rebootedAt: new Date() })]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect(createReliabilityBaseline).not.toHaveBeenCalled();
    expect(afterExit).toHaveLength(0);
  });

  it('writes no marker audit and enqueues nothing when the marker already exists (#5876)', async () => {
    arrange([recoveryRow()]);
    vi.mocked(createReliabilityBaseline).mockResolvedValue(null);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect(createReliabilityBaseline).toHaveBeenCalledTimes(1);
    const { writeAuditEvent } = await import('../../services/auditEvents');
    expect(vi.mocked(writeAuditEvent).mock.calls.some(
      (c) => (c[1] as { action?: string })?.action === 'device.reliability.baseline_set',
    )).toBe(false);
    expect(afterExit).toHaveLength(0);
  });

  it('still completes the check-in when placing the marker fails (#5876)', async () => {
    arrange([recoveryRow()]);
    const failure = new Error('scorer exploded');
    vi.mocked(createReliabilityBaseline).mockRejectedValue(failure);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { captureException } = await import('../../services/sentry');

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect((await res.json()).recoveryMarkerAck).toBe(true);
    expect(recoverySetCalls[0]!.status).toBe('checked_in');
    expect(deviceSetCalls[0]!.recoveredAt).toBeInstanceOf(Date);
    expect(afterExit).toHaveLength(0);
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(failure);
    errSpy.mockRestore();
  });

  it('reports a failed post-commit recompute enqueue instead of dropping it (#5876)', async () => {
    arrange([recoveryRow()]);
    const failure = new Error('redis down');
    vi.mocked(enqueueDeviceReliabilityComputation).mockRejectedValueOnce(failure);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { captureException } = await import('../../services/sentry');

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    for (const work of afterExit.splice(0)) await work();
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(failure);
    errSpy.mockRestore();
  });

  it('does not create a marker for a new-identity recovery (#5876)', async () => {
    arrange([recoveryRow({ identity: 'new' })]);

    const res = await beatWithMarker();

    expect(res.status).toBe(200);
    expect(recoverySetCalls).toHaveLength(0);
    expect(createReliabilityBaseline).not.toHaveBeenCalled();
  });
});

// #4340 — every access-deciding TCC bit must still register as a change, or a
// real permission flip would silently drop out of the state-change audit.
describe('tccPermissionsMeaningfullyChanged (#4340)', () => {
  const base = {
    screenRecording: true,
    accessibility: true,
    fullDiskAccess: true,
    remoteDesktop: null,
    checkedAt: '2026-09-01T00:00:00.000Z',
  };
  const later = '2026-09-01T00:01:00.000Z';

  it.each([
    ['screenRecording', { screenRecording: false }],
    ['accessibility', { accessibility: false }],
    ['fullDiskAccess', { fullDiskAccess: false }],
    ['remoteDesktop null → true', { remoteDesktop: true }],
    ['remoteDesktop null → false', { remoteDesktop: false }],
  ])('detects a %s change', (_label, patch) => {
    expect(tccPermissionsMeaningfullyChanged(base, { ...base, ...patch, checkedAt: later })).toBe(true);
  });

  it('ignores checkedAt and treats a missing remoteDesktop as null', () => {
    const { remoteDesktop: _omit, ...withoutRemote } = base;
    expect(tccPermissionsMeaningfullyChanged(base, { ...withoutRemote, checkedAt: later })).toBe(false);
  });

  it('treats null ↔ object as a change and null ↔ null as none', () => {
    expect(tccPermissionsMeaningfullyChanged(null, base)).toBe(true);
    expect(tccPermissionsMeaningfullyChanged(base, undefined)).toBe(true);
    expect(tccPermissionsMeaningfullyChanged(null, undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------
// Pre-assignment — a device parked in its partner's
// holding org gets a minimal beat: liveness plus credential rotation and
// lifecycle removal. No configuration, upgrade target, trust material,
// helper settings or policy, and no ingest.
// ---------------------------------------------------------------------
describe('POST /agents/:id/heartbeat — parked (pre-assignment) heartbeat', () => {
  // #8318 §6.2: the main agent's parked beat also carries the trust keyset and
  // delegations (so it can verify the signed `rebind` directive) and, while
  // the device is the source of an open reattach intent, the directive.
  const PARKED_ALLOWED_KEYS: Record<'agent' | 'watchdog', string[]> = {
    agent: ['parked', 'commands', 'containment', 'renewCert', 'rotateToken', 'confirmTokenRotation', 'manifestTrustKeys', 'manifestKeyDelegations', 'rebind', 'configUpdate'],
    watchdog: ['parked', 'commands', 'containment', 'renewCert', 'rotateToken', 'confirmTokenRotation'],
  };
  const TRUST_KEYS = ['manifestTrustKeys', 'manifestKeyDelegations'];
  const FORBIDDEN_KEYS = [
    'configUpdate',
    'upgradeTo',
    'helperUpgradeTo',
    'watchdogUpgradeTo',
    'backup_server_url',
    'mergedConfigUpdate',
    'manageRemoteManagement',
    'remoteAccess',
    'networkContextReceipt',
    'helperEnabled',
    'helperSettings',
    'uacInterceptionEnabled',
    'policyProbe',
    'onedriveHelper',
    'recoveryMarkerAck',
    'acknowledgedRollbackObservationId',
    'acknowledgedRestartBitLockerEventIds',
  ];

  // Every ingest branch of the normal path would fire on this body, so "no
  // ingest" is a real assertion rather than a consequence of an empty payload.
  const richHeartbeatBody = {
    agentVersion: '0.70.1',
    hostname: 'renamed-host',
    osVersion: 'Ubuntu 24.04',
    metrics: { cpuPercent: 99, ramPercent: 99, ramUsedMb: 4096, diskPercent: 99, diskUsedGb: 500 },
    ipHistoryUpdate: { deviceId: 'device-1', currentIPs: ['10.0.0.9'] },
    onedriveDeviceState: {
      signedIn: true,
      filesOnDemandOn: true,
      kfmFolderStates: {},
      mountedLibraries: [],
      entitledLibraries: [],
      signedInUpns: ['user@example.com'],
      driftEntries: [],
    },
    healthStatus: { schemaVersion: 1, deviceId: 'device-1', overall: 'healthy' },
    restartBitLockerEvents: [{ id: 'c'.repeat(32), outcome: 'suspended', atUnixMs: 1 }],
  };

  // Credential state that makes BOTH rotation signals due: the certificate is
  // past two thirds of its lifetime and there is no watchdog credential yet.
  const parkedDeviceRow = {
    id: 'device-1',
    orgId: 'pool-org-1',
    siteId: 'pool-site-1',
    hostname: 'host-1',
    osType: 'linux',
    architecture: 'amd64',
    agentVersion: '0.70.0',
    status: 'online',
    agentTokenHash: 'hash',
    watchdogTokenHash: null,
    helperTokenHash: 'helper-hash',
    pendingTokenHash: null,
    pendingTokenExpiresAt: null,
    pendingWatchdogTokenHash: null,
    pendingHelperTokenHash: null,
    tokenIssuedAt: new Date(),
    mtlsCertIssuedAt: new Date(Date.now() - 80 * 3_600_000),
    mtlsCertExpiresAt: new Date(Date.now() + 10 * 3_600_000),
  };

  function buildParkedApp(
    role: 'agent' | 'watchdog' = 'agent',
    flags: { rotationRequired?: boolean; pendingPresented?: boolean } = {},
  ): Hono {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agentTokenRotationRequired', flags.rotationRequired === true);
      c.set('agentPendingTokenPresented', flags.pendingPresented === true);
      c.set('agent', {
        installIncarnation: 1,
        deviceId: 'device-1',
        agentId: 'agent-1',
        orgId: 'pool-org-1',
        partnerId: 'partner-1',
        siteId: 'pool-site-1',
        role,
        tenantDraining: false,
        deviceUninstallDraining: false,
        isPreAssignment: true,
        claimTypeAllowlist: ['self_uninstall'] as const,
        // The token the caller authenticated with: the staged one when it
        // presented the staged credential.
        authTokenHash: flags.pendingPresented ? 'pending-hash' : 'current-hash',
      });
      await next();
    });
    app.route('/agents', heartbeatRoutes);
    return app;
  }

  let setSpy: ReturnType<typeof vi.fn>;
  let whereSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    orgDbContexts.length = 0;
    getActiveTrustKeysetMock.mockReset();
    getActiveManifestKeyDelegationsMock.mockReset();
    // Armed with values the normal path WOULD return, so a fall-through
    // produces a loudly non-empty body.
    getActiveTrustKeysetMock.mockResolvedValue([
      { keyId: 'k-1', publicKeyB64: 'AAA=', validFrom: '2026-01-01T00:00:00.000Z' },
    ]);
    getActiveManifestKeyDelegationsMock.mockResolvedValue([{ keyId: 'k-1' }]);
    selectMock.mockReturnValue(selectChainResolving([parkedDeviceRow]));
    whereSpy = vi.fn(() => whereResultWithReturning());
    setSpy = vi.fn(() => ({ where: whereSpy }));
    updateMock.mockReturnValue({ set: setSpy });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    claimPendingCommandsForDeviceMock.mockResolvedValue([]);
  });

  async function parkedBeat(role: 'agent' | 'watchdog' = 'agent', body: unknown = richHeartbeatBody) {
    return buildParkedApp(role).request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-breeze-agent-session': 'AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA' },
      body: JSON.stringify(role === 'watchdog' ? { ...(body as object), role: 'watchdog' } : body),
    });
  }

  for (const role of ['agent', 'watchdog'] as const) {
    it(`${role}: response carries only commands and credential rotation fields`, async () => {
      const resp = await parkedBeat(role);

      expect(resp.status).toBe(200);
      const body = (await resp.json()) as Record<string, unknown>;
      for (const key of Object.keys(body)) {
        expect(PARKED_ALLOWED_KEYS[role]).toContain(key);
      }
      for (const key of role === 'watchdog' ? [...FORBIDDEN_KEYS, ...TRUST_KEYS] : FORBIDDEN_KEYS.filter((k) => k !== 'configUpdate')) {
        expect(body).not.toHaveProperty(key);
      }
      // #8318 wave T2: the main agent's parked beat carries the TPM
      // attestation switch, and nothing else of the config.
      if (role === 'agent') expect(body.configUpdate).toEqual({ tpm_attestation_enabled: false });
    });

    // #8318 D-1a: the explicit parked signal the agent suspends its loops on.
    // The full beat never carries it (asserted in the normal-path tests below).
    it(`${role}: carries parked: true`, async () => {
      const resp = await parkedBeat(role);

      expect(resp.status).toBe(200);
      expect(((await resp.json()) as Record<string, unknown>).parked).toBe(true);
    });

    it(`${role}: claims only self_uninstall`, async () => {
      await parkedBeat(role);

      expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledTimes(1);
      expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledWith({ deviceId: 'device-1', agentId: 'agent-1', installIncarnation: 1, agentSessionId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa' }, 10, role, ['self_uninstall']);
    });

    it(`${role}: runs no ingest, config, upgrade, policy or trust resolution`, async () => {
      await parkedBeat(role);

      expect(insertMock).not.toHaveBeenCalled();
      const { writeAuditEvent } = await import('../../services/auditEvents');
      expect(writeAuditEvent).not.toHaveBeenCalled();
      const { processDeviceIPHistoryUpdate } = await import('../../services/deviceIpHistory');
      expect(processDeviceIPHistoryUpdate).not.toHaveBeenCalled();
      const { publishEvent } = await import('../../services/eventBus');
      expect(publishEvent).not.toHaveBeenCalled();
      expect(recordAgentHealthObservationMock).not.toHaveBeenCalled();
      expect(ingestRollbackObservationMock).not.toHaveBeenCalled();
      expect(recordRestartBitLockerEventsMock).not.toHaveBeenCalled();
      expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
      expect(loadTopologyFlagsMock).not.toHaveBeenCalled();
      expect(withResolvedTopologyFlagsMock).not.toHaveBeenCalled();
      if (role === 'watchdog') {
        expect(getActiveTrustKeysetMock).not.toHaveBeenCalled();
        expect(getActiveManifestKeyDelegationsMock).not.toHaveBeenCalled();
        expect(rebindDirectiveForBeatMock).not.toHaveBeenCalled();
      }

      const helpers = await import('./helpers');
      expect(helpers.maybeQueueThresholdFilesystemAnalysis).not.toHaveBeenCalled();
      expect(helpers.getOrgAgentUpdateConfig).not.toHaveBeenCalled();
      expect(helpers.resolvePinnedUpgradeTarget).not.toHaveBeenCalled();
      expect(helpers.buildEventLogConfigUpdate).not.toHaveBeenCalled();
      expect(helpers.buildMonitoringConfigUpdate).not.toHaveBeenCalled();
      expect(helpers.buildPamConfigUpdate).not.toHaveBeenCalled();
      expect(helpers.buildPatchSourceConfigUpdate).not.toHaveBeenCalled();
      expect(helpers.buildOnedriveHelperConfigUpdate).not.toHaveBeenCalled();
      expect(helpers.loadOnedriveHelperConfigPlan).not.toHaveBeenCalled();
      expect(helpers.buildPolicyProbeConfigUpdate).not.toHaveBeenCalled();
      expect(helpers.buildHelperConfigUpdate).not.toHaveBeenCalled();
      expect(helpers.buildWarrantyConfigUpdate).not.toHaveBeenCalled();
      const { resolveRemoteAccessForDevice } = await import('../../services/remoteAccessPolicy');
      expect(resolveRemoteAccessForDevice).not.toHaveBeenCalled();
    });

    it(`${role}: reads and writes under an org context without the partner-wide read axis`, async () => {
      await parkedBeat(role);

      expect(orgDbContexts.length).toBeGreaterThan(0);
      for (const ctx of orgDbContexts) {
        expect(ctx).toMatchObject({ scope: 'organization', orgId: 'pool-org-1', accessibleOrgIds: ['pool-org-1'] });
        expect(ctx.currentPartnerId ?? null).toBeNull();
      }
    });
  }

  const PARKED_CONFIG = { configUpdate: { tpm_attestation_enabled: false } };
  const PARKED_TRUST = {
    manifestTrustKeys: [{ keyId: 'k-1', publicKeyB64: 'AAA=', validFrom: '2026-01-01T00:00:00.000Z' }],
    manifestKeyDelegations: [{ keyId: 'k-1' }],
  };

  it('agent: still delivers token rotation, never certificate renewal (#8318 spec §10.4)', async () => {
    // The fixture's certificate is past two thirds of its lifetime: the full
    // beat would ask for renewal, the parked beat does not.
    const resp = await parkedBeat('agent');

    const body = (await resp.json()) as Record<string, unknown>;
    expect(body).toEqual({ parked: true, containment: { networkIsolation: null }, commands: [], rotateToken: true, ...PARKED_TRUST, ...PARKED_CONFIG });
  });

  it('agent: a superseded-token caller is not asked to rotate (request flags reach the shared helper)', async () => {
    const resp = await buildParkedApp('agent', { rotationRequired: true }).request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(richHeartbeatBody),
    });

    expect(await resp.json()).toEqual({ parked: true, containment: { networkIsolation: null }, commands: [], ...PARKED_TRUST, ...PARKED_CONFIG });
  });

  it('agent (#8318 §6.2): records the declared rebind capability and returns the signed directive', async () => {
    const directive = {
      intentId: '00000000-0000-4000-8000-0000000000a1',
      nonce: '0123456789abcdef0123456789abcdef',
      targetDeviceId: '00000000-0000-4000-8000-000000000004',
      targetOrgId: '00000000-0000-4000-8000-000000000001',
      targetSiteId: '00000000-0000-4000-8000-000000000003',
      expiresAt: '2026-10-09T19:15:00Z',
      keyId: 'k-1',
      signature: 'sig',
    };
    rebindDirectiveForBeatMock.mockResolvedValueOnce(directive);

    const resp = await parkedBeat('agent', { ...richHeartbeatBody, securityCapabilities: { rebindProtocolVersion: 1 } });

    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.rebind).toEqual(directive);
    expect(body.manifestTrustKeys).toEqual(PARKED_TRUST.manifestTrustKeys);
    expect(rebindDirectiveForBeatMock).toHaveBeenCalledWith({ deviceId: 'device-1', agentId: 'agent-1', rebindProtocolVersion: 1 });
    const written = setSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(written.rebindProtocolVersion).toBe(1);
  });

  it('agent (#8318 §6.2): an unknown rebind version is recorded as 0 and asks for no directive', async () => {
    await parkedBeat('agent', { ...richHeartbeatBody, securityCapabilities: { rebindProtocolVersion: 7 } });

    expect(rebindDirectiveForBeatMock).toHaveBeenCalledWith({ deviceId: 'device-1', agentId: 'agent-1', rebindProtocolVersion: 0 });
    const written = setSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(written.rebindProtocolVersion).toBe(0);
  });

  it('agent: a staged-token caller is told to confirm when the implicit promotion does not land', async () => {
    selectMock.mockReturnValue(selectChainResolving([{
      ...parkedDeviceRow,
      pendingTokenHash: 'pending-hash',
      pendingTokenExpiresAt: new Date(Date.now() + 3_600_000),
    }]));
    // The promotion CAS matches no row.
    promotePendingAgentCredentialsMock.mockResolvedValueOnce(false);

    const resp = await buildParkedApp('agent', { pendingPresented: true }).request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(richHeartbeatBody),
    });

    expect(await resp.json()).toEqual({ parked: true, containment: { networkIsolation: null }, commands: [], confirmTokenRotation: true, ...PARKED_TRUST, ...PARKED_CONFIG });
    // Promotion was attempted for exactly the staged hash the caller presented.
    expect(promotePendingAgentCredentialsMock).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({ deviceId: 'device-1' }),
      pendingTokenHash: 'pending-hash',
      expectedAgentTokenHash: 'hash',
    }));
  });

  it('agent: delivers a queued self_uninstall', async () => {
    claimPendingCommandsForDeviceMock.mockResolvedValueOnce([
      { id: 'cmd-uninstall', type: 'self_uninstall', deviceId: 'device-1', payload: {}, executedAt: new Date() },
    ]);

    const resp = await parkedBeat('agent');

    const body = (await resp.json()) as { commands: Array<{ type: string }> };
    expect(body.commands.map((cmd) => cmd.type)).toEqual(['self_uninstall']);
  });

  it('agent: records liveness only — lastSeenAt, online status, agent version and the rebind capability, guarded against terminal statuses', async () => {
    await parkedBeat('agent');

    expect(setSpy).toHaveBeenCalledTimes(1);
    const written = setSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual(['agentVersion', 'lastSeenAt', 'rebindProtocolVersion', 'status']);
    expect(written.rebindProtocolVersion).toBe(0);
    expect(written.status).toBe('online');
    expect(written.agentVersion).toBe('0.70.1');
    expect(written.lastSeenAt).toBeInstanceOf(Date);
    expect(whereSpy.mock.calls[0]![0]).toEqual(
      and(and(eq(devices.id, 'device-1'), eq(devices.agentId, 'agent-1')), notInArray(devices.status, ['decommissioned', 'quarantined'])),
    );
  });

  it('agent: requests a status re-evaluation with the status the same UPDATE replaced', async () => {
    whereSpy.mockImplementation(() => whereResultWithReturning([{ id: 'device-1', previousStatus: 'offline' }]));

    const resp = await parkedBeat('agent');

    expect(resp.status).toBe(200);
    expect(requestStatusTransitionReevaluationMock).toHaveBeenCalledWith({
      deviceId: 'device-1', orgId: 'pool-org-1', from: 'offline', to: 'online',
    });
  });

  it('watchdog: a parked watchdog beat writes no status and requests no status re-evaluation', async () => {
    await parkedBeat('watchdog');

    expect(requestStatusTransitionReevaluationMock).not.toHaveBeenCalled();
  });

  it('watchdog: records watchdog liveness only and receives no rotation signal', async () => {
    const resp = await parkedBeat('watchdog');

    const body = (await resp.json()) as Record<string, unknown>;
    expect(body).toEqual({ parked: true, commands: [], containment: { networkIsolation: null } });
    expect(setSpy).toHaveBeenCalledTimes(1);
    const written = setSpy.mock.calls[0]![0] as Record<string, unknown>;
    // #4297 — watchdogEdition rides with watchdogVersion so the pair always
    // describes the same build; this body reports none, so it is cleared.
    expect(Object.keys(written).sort()).toEqual(['watchdogEdition', 'watchdogLastSeen', 'watchdogStatus', 'watchdogVersion']);
    expect(written.watchdogEdition).toBeNull();
    expect(whereSpy.mock.calls[0]![0]).toEqual(
      and(and(eq(devices.id, 'device-1'), eq(devices.agentId, 'agent-1')), notInArray(devices.status, ['decommissioned', 'quarantined'])),
    );
  });

  it("watchdog: records the watchdog's reported edition with its version (#4297)", async () => {
    await parkedBeat('watchdog', { ...richHeartbeatBody, agentEdition: 'hosted' });

    expect(setSpy).toHaveBeenCalledTimes(1);
    const written = setSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(written).toMatchObject({ watchdogVersion: '0.70.1', watchdogEdition: 'hosted' });
  });

  it('agent: a parked main-agent beat never writes watchdogEdition (#4297)', async () => {
    await parkedBeat('agent', { ...richHeartbeatBody, agentEdition: 'hosted' });

    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0]![0]).not.toHaveProperty('watchdogEdition');
  });

  it('refuses a credential role mismatch the same way the full beat does', async () => {
    const resp = await buildParkedApp('agent').request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...richHeartbeatBody, role: 'watchdog' }),
    });

    expect(resp.status).toBe(401);
    expect(await resp.json()).toMatchObject({ code: 'RE_ENROLLMENT_REQUIRED' });
    expect(claimPendingCommandsForDeviceMock).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('a device in a regular org still gets the full heartbeat (positive control)', async () => {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toContain('configUpdate');
    expect(Object.keys(body)).toContain('manifestTrustKeys');
  });
});

describe('POST /agents/:id/heartbeat — UniFi collector presence hint (#7970)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    callOrder.length = 0;
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(selectChainResolving([{
      id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host-1',
      osType: 'windows', osVersion: 'Windows 11', osBuild: null, architecture: 'amd64',
      agentVersion: '0.70.0', deviceRole: 'workstation', deviceRoleSource: 'auto',
      agentTokenHash: 'hash', tokenIssuedAt: new Date(),
    }]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    getActiveTrustKeysetMock.mockResolvedValue([]);
    deviceHasAgentCollectorsMock.mockReset();
  });

  async function beatConfig(): Promise<Record<string, unknown>> {
    const resp = await buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minimalHeartbeatBody),
    });
    expect(resp.status).toBe(200);
    return (((await resp.json()) as Record<string, unknown>).configUpdate ?? {}) as Record<string, unknown>;
  }

  it('sends true for a collector device, probing by the token org and device inside a savepoint of the policy context', async () => {
    deviceHasAgentCollectorsMock.mockImplementation(async () => {
      callOrder.push('unifi:probe');
      return true;
    });
    expect((await beatConfig()).unifi_collectors_assigned).toBe(true);
    expect(deviceHasAgentCollectorsMock).toHaveBeenCalledWith(expect.anything(), 'device-1', 'org-1');
    const probe = callOrder.indexOf('unifi:probe');
    expect(callOrder[probe - 1]).toBe('savepoint');
    expect(probe).toBeGreaterThan(callOrder.lastIndexOf('dbContext:opened'));
    expect(probe).toBeLessThan(callOrder.lastIndexOf('dbContext:released'));
  });

  it('sends false for a collector-less device and serves later beats from the shared negative cache', async () => {
    deviceHasAgentCollectorsMock.mockResolvedValue(false);
    expect((await beatConfig()).unifi_collectors_assigned).toBe(false);
    selectMock.mockReturnValueOnce(selectChainResolving([{
      id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host-1', osType: 'windows',
      agentVersion: '0.70.0', deviceRole: 'workstation', deviceRoleSource: 'auto', agentTokenHash: 'hash', tokenIssuedAt: new Date(),
    }]));
    expect((await beatConfig()).unifi_collectors_assigned).toBe(false);
    expect(deviceHasAgentCollectorsMock).toHaveBeenCalledTimes(1);
  });

  it('never caches "present": a collector device probes on every beat', async () => {
    deviceHasAgentCollectorsMock.mockResolvedValue(true);
    await beatConfig();
    selectMock.mockReturnValueOnce(selectChainResolving([{
      id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host-1', osType: 'windows',
      agentVersion: '0.70.0', deviceRole: 'workstation', deviceRoleSource: 'auto', agentTokenHash: 'hash', tokenIssuedAt: new Date(),
    }]));
    expect((await beatConfig()).unifi_collectors_assigned).toBe(true);
    expect(deviceHasAgentCollectorsMock).toHaveBeenCalledTimes(2);
  });

  it('omits the key (agent: no change) when the probe fails, and still delivers the heartbeat', async () => {
    const { captureException } = await import('../../services/sentry');
    deviceHasAgentCollectorsMock.mockRejectedValue(new Error('probe failed'));
    const config = await beatConfig();
    expect(config).not.toHaveProperty('unifi_collectors_assigned');
    expect(captureException).toHaveBeenCalled();
  });
});


describe('heartbeat agent update isolation version floor', () => {
  const episode = { id: 'isolation-1', deviceId: 'device-1', state: 'verified', desiredState: 'isolated' };
  const deviceRow = {
    id: 'device-1', orgId: 'org-1', hostname: 'host', osType: 'windows', architecture: 'amd64',
    agentVersion: '0.65.10', watchdogVersion: null, lastSeenAt: new Date(Date.now() - 20 * 60_000),
    mainAgentSilentSince: null,
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockReturnValueOnce(selectChainResolving([deviceRow]));
    selectMock.mockReturnValue(selectChainResolving([]));
    updateMock.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })) });
    insertMock.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    const helpers = await import('./helpers');
    vi.mocked(helpers.compareAgentVersions).mockReturnValue(1);
    vi.mocked(helpers.agentAcceptsServedEdition).mockReturnValue(true);
    vi.mocked(helpers.getOrgAgentUpdateConfig).mockResolvedValue({ settings: { policy: 'auto', maintenanceWindow: null }, pins: { agent: null, watchdog: null } });
    vi.mocked(helpers.resolvePinnedUpgradeTarget).mockResolvedValue('0.66.0');
    const { findUnresolvedEpisode } = await import('../../services/networkIsolation/episodeStore');
    vi.mocked(findUnresolvedEpisode).mockResolvedValue(episode as never);
    const { reconcileContainmentReport } = await import('../../services/networkIsolation/reconcile');
    vi.mocked(reconcileContainmentReport).mockImplementation(async (_tx, _device, _report, _at, context) => { context!.row = episode as never; });
  });
  afterEach(async () => {
    const { findUnresolvedEpisode } = await import('../../services/networkIsolation/episodeStore');
    vi.mocked(findUnresolvedEpisode).mockResolvedValue(null);
    const { reconcileContainmentReport } = await import('../../services/networkIsolation/reconcile');
    vi.mocked(reconcileContainmentReport).mockImplementation(async (_tx, _device, _report, _at, context) => { context!.row = null; });
  });
  async function post(role: 'agent' | 'watchdog') {
    return (role === 'watchdog' ? buildWatchdogApp() : buildApp()).request('/agents/device-1/heartbeat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, role, watchdogState: 'FAILOVER' }),
    });
  }
  it.each(['agent', 'watchdog'] as const)('withholds an unsafe %s target while an episode is unresolved', async (role) => {
    const response = await post(role);
    expect(response.status).toBe(200);
    expect((await response.json()).upgradeTo).toBeFalsy();
    const { findUnresolvedEpisode } = await import('../../services/networkIsolation/episodeStore');
    expect(findUnresolvedEpisode).toHaveBeenCalledTimes(role === 'watchdog' ? 1 : 0);
  });
  it.each(['agent', 'watchdog'] as const)('allows a supported %s target while an episode is unresolved', async (role) => {
    const { resolvePinnedUpgradeTarget } = await import('./helpers');
    vi.mocked(resolvePinnedUpgradeTarget).mockResolvedValue('999.0.0');
    const response = await post(role);
    expect(response.status).toBe(200);
    expect((await response.json()).upgradeTo).toBe('999.0.0');
    const { findUnresolvedEpisode } = await import('../../services/networkIsolation/episodeStore');
    expect(findUnresolvedEpisode).not.toHaveBeenCalled();
  });
  it('allows an ordinary target once the episode has resolved', async () => {
    const { reconcileContainmentReport } = await import('../../services/networkIsolation/reconcile');
    vi.mocked(reconcileContainmentReport).mockImplementation(async (_tx, _device, _report, _at, context) => { context!.row = { ...episode, state: 'released' } as never; });
    const response = await post('agent');
    expect((await response.json()).upgradeTo).toBe('0.66.0');
  });
  it.each(['release_requested', 'released_locally', 'self_released'])('keeps the floor during %s', async (state) => {
    const { reconcileContainmentReport } = await import('../../services/networkIsolation/reconcile');
    vi.mocked(reconcileContainmentReport).mockImplementation(async (_tx, _device, _report, _at, context) => { context!.row = { ...episode, state } as never; });
    const response = await post('agent');
    expect((await response.json()).upgradeTo).toBeFalsy();
  });
  it('fails the heartbeat when reconciliation lookup fails outside a savepoint', async () => {
    const { reconcileContainmentReport } = await import('../../services/networkIsolation/reconcile');
    vi.mocked(reconcileContainmentReport).mockRejectedValueOnce(new Error('isolation lookup unavailable'));
    const response = await post('agent');
    expect(response.status).toBeGreaterThanOrEqual(500);
  });
  it('withholds an unsafe normal upgrade when reconciliation did not establish episode state', async () => {
    const { reconcileContainmentReport, buildContainmentHeartbeatBlock } = await import('../../services/networkIsolation/reconcile');
    vi.mocked(reconcileContainmentReport).mockResolvedValueOnce(undefined);
    vi.mocked(buildContainmentHeartbeatBlock).mockResolvedValueOnce({ networkIsolation: null });
    const response = await post('agent');
    expect(response.status).toBe(200);
    expect((await response.json()).upgradeTo).toBeFalsy();
  });
  it('does not launch an MSI edition migration while isolation is unresolved', async () => {
    const { agentAcceptsServedEdition } = await import('./helpers');
    vi.mocked(agentAcceptsServedEdition).mockReturnValueOnce(false);
    const { maybeDispatchEditionMigration } = await import('../../services/agentEditionAutoMigrate');
    const response = await post('agent');
    expect(response.status).toBe(200);
    expect(maybeDispatchEditionMigration).not.toHaveBeenCalled();
  });
  it('never queries episodes on a watchdog heartbeat with no upgrade candidate', async () => {
    const { compareAgentVersions } = await import('./helpers');
    vi.mocked(compareAgentVersions).mockReturnValue(0);
    await post('watchdog');
    const { findUnresolvedEpisode } = await import('../../services/networkIsolation/episodeStore');
    expect(findUnresolvedEpisode).not.toHaveBeenCalled();
  });
  it('withholds watchdog recovery on an episode lookup failure', async () => {
    const { findUnresolvedEpisode } = await import('../../services/networkIsolation/episodeStore');
    const failure = new Error('episode lookup unavailable');
    vi.mocked(findUnresolvedEpisode).mockRejectedValueOnce(failure);
    const response = await post('watchdog');
    expect(response.status).toBe(200);
    expect((await response.json()).upgradeTo).toBeFalsy();
    const { captureException } = await import('../../services/sentry');
    expect(captureException).toHaveBeenCalledWith(failure, undefined, {
      phase: 'isolation_watchdog_upgrade_lookup', deviceId: 'device-1', orgId: 'org-1',
    });
  });
});

// A heartbeat that renames the device runs the same hostname-collision check
// enrollment runs, after the rename is written.
describe('POST /agents/:id/heartbeat — hostname collision check on rename', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReturnValueOnce(selectChainResolving([watchdogDeviceRow]));
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn(() => whereResultWithReturning()) })),
    });
    insertMock.mockImplementation(() => ({ values: vi.fn(() => Promise.resolve(undefined)) }));
    selectMock.mockReturnValue(selectChainResolving([]));
  });

  async function beat(hostname: string) {
    return buildApp().request('/agents/device-1/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...minimalHeartbeatBody, hostname }),
    });
  }

  it('checks the new hostname once the rename is written', async () => {
    const resp = await beat('host-2');

    expect(resp.status).toBe(200);
    expect(raiseRenamedHostnameCollisionAlertMock).toHaveBeenCalledTimes(1);
    expect(raiseRenamedHostnameCollisionAlertMock).toHaveBeenCalledWith({ deviceId: 'device-1', hostname: 'host-2' });
  });

  it('does not check a beat that repeats the stored hostname', async () => {
    const resp = await beat('host-1');

    expect(resp.status).toBe(200);
    expect(raiseRenamedHostnameCollisionAlertMock).not.toHaveBeenCalled();
  });
});

// The agent config read is main-agent only, by its own guard rather than by
// where the router is mounted; the watchdog keeps its heartbeat.
describe('GET /agents/:id/config — credential role', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses the watchdog credential before any read', async () => {
    const resp = await buildWatchdogApp().request('/agents/device-1/config');

    expect(resp.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
  });
});
