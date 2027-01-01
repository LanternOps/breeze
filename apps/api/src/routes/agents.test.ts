import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';
import { agentRoutes } from './agents';

// Public download routes (routes/agents/download.ts) take their per-IP
// limiter's Redis client from ../services and fail closed (503) without one.
// services/aiAgent.ts (reached transitively) resolves session models through
// the registry (W03 #7601); stub its DB adapters under this partial schema mock.
vi.mock('../services/aiModels/sessionModel', () => ({ chooseSessionModel: vi.fn() }));
vi.mock('../services/aiModels/candidateLoader', () => ({ readOrgPartnerId: vi.fn() }));

vi.mock('../services', () => ({
  getRedis: vi.fn(() => ({})),
}));
vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => ({
    multi: vi.fn(),
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK'),
    del: vi.fn(async () => 1),
    incr: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
  })),
}));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({
    allowed: true,
    remaining: 9,
    resetAt: new Date(Date.now() + 60_000),
  })),
}));
vi.mock('../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeAuditEvent: vi.fn()
}));
// Enrollment now gates on tenant status; default to an active tenant so these
// existing enroll tests exercise the success path. Suspended-tenant gating is
// covered in routes/agents/enrollment.test.ts. agentAuth (the other
// tenantStatus consumer) is mocked separately below, so getActiveOrgTenant is
// the only export reachable here.
vi.mock('../services/tenantStatus', () => ({
  getActiveOrgTenant: vi.fn(async () => ({ orgId: 'org-active', partnerId: 'partner-active' })),
}));
vi.mock('../services/partnerDeviceCapacity', () => ({
  admitPartnerDeviceCapacity: vi.fn(async (_tx: unknown, input: { expectedPartnerId: string }) => ({
    allowed: true,
    partnerId: input.expectedPartnerId,
    maxDevices: null,
    activeCount: null,
  })),
  PartnerDeviceCapacityError: class PartnerDeviceCapacityError extends Error {},
}));
// What the automatic scan knows about the device. The one statement behind it is
// proven on real Postgres (filesystemAutomaticScan.integration.test.ts); the decision is real.
vi.mock('../services/filesystemAutomaticScan', async (importActual) => ({
  ...(await importActual<typeof import('../services/filesystemAutomaticScan')>()),
  loadAutomaticScanFacts: vi.fn(async () => ({
    lastSnapshotAt: null, scanInFlight: false, lastCommandAt: null, lastCommandEndedAt: null,
    volumeRuns: [], volumeSnapshotAt: null, hasCheckpoint: false, lastBaselineCompletedAt: null,
    lastAppliedCommandId: null, lastDiskUsedPercent: null, disks: [],
  })),
}));

vi.mock('../services/filesystemAnalysis', () => ({
  claimFilesystemScanGeneration: vi.fn(async () => 'claimed'),
  setFilesystemScanGeneration: vi.fn(),
  parseFilesystemAnalysisStdout: vi.fn(() => ({ summary: { filesScanned: 1 } })),
  saveFilesystemSnapshot: vi.fn(() => Promise.resolve({ id: 'snapshot-1' })),
  getFilesystemScanState: vi.fn(() => Promise.resolve(null)),
  mergeFilesystemAnalysisPayload: vi.fn((_existing, incoming) => incoming),
  readCheckpointPendingDirectories: vi.fn(() => []),
  readHotDirectories: vi.fn(() => []),
  upsertFilesystemScanState: vi.fn(() => Promise.resolve({ deviceId: 'device-123' })),
}));

const emptyWhere = () => vi.fn(() => Object.assign(Promise.resolve([]), {
  limit: vi.fn(() => Promise.resolve([])),
  // `.orderBy()` must be BOTH awaitable and `.limit()`-chainable: the
  // enrollment colliding-device lookup (#2764) awaits `.orderBy(...)`
  // directly (it deliberately has no `.limit`), while other resolvers
  // still order-then-limit.
  orderBy: vi.fn(() => Object.assign(Promise.resolve([]), {
    limit: vi.fn(() => Promise.resolve([]))
  }))
}));
// `.innerJoin()` chains to itself, so a joined read (the config-policy
// compliance probe read, #11976) also resolves to [] by default.
const joinableFrom = (): { where: ReturnType<typeof emptyWhere>; innerJoin: ReturnType<typeof vi.fn>; leftJoin: ReturnType<typeof vi.fn> } => ({
  where: emptyWhere(),
  innerJoin: vi.fn(() => joinableFrom()),
  leftJoin: vi.fn(() => joinableFrom()),
});
const defaultSelectChain = () => ({
  from: vi.fn(() => joinableFrom())
});

// The heartbeat's own-row read is `.limit(1).for('no key update')` (#8318 §6.4,
// selectOwnDeviceRowForUpdate); every other read awaits `.limit()` directly.
const lockableRows = (rows: unknown) => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) });
const lockableLimit = (rows: unknown) => vi.fn(() => lockableRows(rows));

const defaultInsertChain = () => ({
  values: vi.fn(() => ({
    onConflictDoNothing: vi.fn(() => ({
      returning: vi.fn(() => Promise.resolve([]))
    })),
    returning: vi.fn(() => Promise.resolve([]))
  }))
});

const defaultUpdateChain = () => ({
  set: vi.fn(() => ({
    where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
      returning: vi.fn(() => Promise.resolve([]))
    }))
  }))
});

function mockResolvedEnrollmentPartner(partnerId = 'partner-123') {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ partnerId }]),
      }),
    }),
  } as any);
}

// Holding-org delivery eligibility is its own read, covered by the
// helpers.filesystemAnalysis suite and parkedCommandDelivery.integration.test.ts;
// kept out of this suite's ordered select queue.
vi.mock('../services/unassignedPool/deliveryEligibility', async () => ({
  ...(await vi.importActual<typeof import('../services/unassignedPool/deliveryEligibility')>(
    '../services/unassignedPool/deliveryEligibility',
  )),
  isParkedDevice: vi.fn(async () => false),
  assertCommandDeliverable: vi.fn(async () => undefined),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => defaultSelectChain()),
    insert: vi.fn(() => defaultInsertChain()),
    update: vi.fn(() => defaultUpdateChain()),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve())
    })),
    transaction: vi.fn(),
    execute: vi.fn()
  },
  withDbAccessContext: vi.fn(async (_ctx: any, fn: any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: any) => fn()),
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  runAfterDbContextCommit: vi.fn(),
  // #8053 W1a-1: DeferredCacheFills consults these.
  hasDbAccessContext: () => false,
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' })),
  runAfterDbContextExit: (_label: string, work: () => unknown) => { work(); },
  // #3530: the command-result route's CAS + persistence savepoint.
  withDbTransaction: vi.fn(async (fn: any) => fn()),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, accessibleOrgIds: null }
}));

// #9521: the enrollment transaction takes the org's partner-export lock via
// tx.execute; the transaction mock here hands over the bare db mock, whose
// execute does nothing. The lock's own behaviour is covered by enrollment.test.ts and
// enrollmentDeadlock.integration.test.ts.
vi.mock('../db/partnerExportLock', () => ({
  lockPartnerExportOrg: vi.fn(async () => undefined),
}));

vi.mock('../db/schema', () => ({
  deviceReliability: { deviceId: 'deviceId', details: 'details', reliabilityScore: 'reliabilityScore', trendDirection: 'trendDirection' },
  deviceReliabilityBaselines: { id: 'id', deviceId: 'deviceId', baselineAt: 'baselineAt', createdAt: 'createdAt', clearedAt: 'clearedAt', reason: 'reason', source: 'source' },
  devices: {},
  deviceHardware: {},
  deviceNetwork: {},
  deviceMetrics: {},
  deviceFilesystemSnapshots: {},
  deviceCommands: {},
  automationPolicies: {
    rules: 'rules',
    orgId: 'orgId',
    enabled: 'enabled'
  },
  enrollmentKeys: {},
  deviceDisks: {},
  deviceRegistryState: {},
  deviceConfigState: {},
  deviceConnections: {},
  softwareInventory: {},
  patches: {},
  devicePatches: {},
  devicePatchCompliance: {},
  deviceEventLogs: {},
  deviceChangeLog: {},
  securityStatus: {},
  securityThreats: {},
  securityScans: {},
  deviceSessions: {},
  agentVersions: {},
  organizations: {},
  // reliabilityScoring.ts builds SCORING_HISTORY_COLUMNS from these at module
  // load; it's reachable from this suite via reliabilityWorker, so the partial
  // schema mock must expose the projected columns or the whole file fails to load.
  deviceReliabilityHistory: {
    collectedAt: 'collectedAt',
    uptimeSeconds: 'uptimeSeconds',
    bootTime: 'bootTime',
    crashEvents: 'crashEvents',
    appHangs: 'appHangs',
    serviceFailures: 'serviceFailures',
    hardwareErrors: 'hardwareErrors',
  },
  peripheralEventTypeEnum: { enumValues: ['connected', 'disconnected', 'blocked', 'allowed'] },
  backupJobs: {},
  patchPolicies: {},
  alertRules: {},
  backupConfigs: { orgId: 'orgId' },
  securityPolicies: { orgId: 'orgId' },
  configurationPolicies: {},
  // #11976: the policy probe build also reads config-policy compliance rules.
  configPolicyComplianceRules: {},
  configPolicyEffectiveFeatureLinks: {},
  deviceGroupMemberships: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {},
  // networkBaseline.ts reads discoveredAssetTypeEnum.enumValues at module load;
  // an import reachable from this suite pulls it in, so the partial schema mock
  // must expose the enum or the whole file fails to load.
  discoveredAssetTypeEnum: { enumValues: [
    'workstation', 'server', 'printer', 'router', 'switch', 'firewall',
    'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown',
  ] },
  // unifiTelemetryService.ts builds a canonical-MAC sql fragment from
  // discoveredAssets.macAddress at module load (#5087), and this suite reaches
  // it transitively, so the partial mock must expose the column too.
  discoveredAssets: { id: 'id', macAddress: 'mac_address' },
}));

vi.mock('../services/enrollmentKeySecurity', async () => {
  // Dynamic import: vi.mock factories are hoisted above this file's imports.
  const { createHash } = await import('node:crypto');
  return {
    hashEnrollmentKey: vi.fn((key: string) => `hashed-${key}`),
    hashEnrollmentKeyCandidates: vi.fn((key: string) => [`hashed-${key}`]),
    generateEnrollmentKey: vi.fn(() => 'ek_test123'),
    // Real implementation, not a stub: the enrollment-secret cases below
    // compare actual digests, and stubbing would make the mismatch-rejection
    // assertions vacuous.
    hashEnrollmentSecret: vi.fn((secret: string) =>
      createHash('sha256').update(secret).digest('hex')),
  };
});

vi.mock('../services/cloudflareMtls', () => ({
  CloudflareMtlsService: {
    fromEnv: vi.fn(() => null)
  }
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: vi.fn().mockResolvedValue('event-id'),
  getEventBus: vi.fn(() => ({ subscribe: vi.fn(), publish: vi.fn() })),
  EventType: {}
}));

// Topology flags are resolved before the heartbeat's org block (US 2026-09-22
// pool deadlock); keep that read off the positional select mocks below.
vi.mock('../services/topology/flags', () => ({
  loadTopologyFlags: vi.fn(async () => ({ materialization: false, ui: false, physical: false, interfaceHealth: false, diagnostics: false, ai: false })),
  withResolvedTopologyFlags: vi.fn(async (_resolved: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('./backup/verificationService', () => ({
  processBackupVerificationResult: vi.fn(),
}));

vi.mock('../services/vaultSyncPersistence', () => ({
  applyVaultSyncCommandResult: vi.fn(),
}));

vi.mock('../services/restoreResultPersistence', () => ({
  updateRestoreJobByCommandId: vi.fn(),
}));

vi.mock('../services/automationTerminalEvidence', () => ({
  applyCommandAutomationTerminal: vi.fn(),
}));

vi.mock('../services/commandQueue', () => ({
  queueCommandForExecution: vi.fn(),
  CommandTypes: {
    COLLECT_AUDIT_POLICY: 'collect_audit_policy',
    APPLY_AUDIT_POLICY_BASELINE: 'apply_audit_policy_baseline',
  }
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next())
}));

vi.mock('../middleware/agentAuth', () => ({
  agentAuthMiddleware: vi.fn((c: any, next: any) => {
    c.set('agent', {
      installIncarnation: 1,
      deviceId: 'device-123',
      agentId: 'agent-123',
      orgId: 'org-123',
      siteId: 'site-123',
      role: 'agent'
    });
    return next();
  }),
  isAgentTokenRotationDue: vi.fn(() => false),
}));

vi.mock('../services/commandDispatch', () => ({
  claimPendingCommandsForDevice: vi.fn().mockResolvedValue([]),
}));

import { db, getCurrentDbAccessContext, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import {
  devices as devicesTable,
  automationPolicies as automationPoliciesTable,
  configPolicyComplianceRules as configPolicyComplianceRulesTable,
} from '../db/schema';
import { saveFilesystemSnapshot } from '../services/filesystemAnalysis';
import { queueCommandForExecution } from '../services/commandQueue';
import { processBackupVerificationResult } from './backup/verificationService';
import { claimPendingCommandsForDevice } from '../services/commandDispatch';
import { agentAuthMiddleware } from '../middleware/agentAuth';
import { __resetHotPathCachesForTests } from '../services/hotPathCacheRegistry';

describe('agent routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetHotPathCachesForTests(); // per-org heartbeat caches (#8053)
    // Reset db mock implementations to factory defaults (clearAllMocks doesn't reset mockReturnValue)
    vi.mocked(db.select).mockImplementation(() => defaultSelectChain() as any);
    vi.mocked(db.insert).mockImplementation(() => defaultInsertChain() as any);
    vi.mocked(db.update).mockImplementation(() => defaultUpdateChain() as any);
    vi.mocked(db.transaction).mockReset();
    vi.mocked(db.transaction).mockImplementation(async (fn) => fn(db as never));
    app = new Hono();
    app.route('/agents', agentRoutes);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('GET /agents/install.sh', () => {
    it('serves public install and uninstall scripts without agent-token auth', async () => {
      vi.stubEnv('PUBLIC_API_URL', 'https://rmm.example.com');
      const installRes = await app.request('/agents/install.sh');
      const windowsInstallRes = await app.request('/agents/install.ps1');
      const uninstallRes = await app.request('/agents/uninstall.sh');

      expect(installRes.status).toBe(200);
      expect(windowsInstallRes.status).toBe(200);
      expect(uninstallRes.status).toBe(200);
      expect(await uninstallRes.text()).toContain('case "$uname_s"');
      expect(agentAuthMiddleware).not.toHaveBeenCalled();
    });

    it('does not apply script auth bypasses to nested or lookalike paths', async () => {
      await app.request('/agents/install.sh/heartbeat');
      await app.request('/agents/install.ps1/heartbeat');
      await app.request('/agents/install.ps1x/heartbeat');

      expect(agentAuthMiddleware).toHaveBeenCalledTimes(3);
    });

    it('requires Linux agent checksum metadata verification before install', async () => {
      const res = await app.request('/agents/install.sh');

      expect(res.status).toBe(200);
      const script = await res.text();
      expect(script).toContain('/api/v1/agent-versions/latest?platform=${OS}&arch=${ARCH}&component=agent');
      expect(script).toContain('verify_sha256 "$TMPFILE" "$EXPECTED_SHA256"');
      expect(script).toContain('Refusing to install without a trusted checksum');
    });
  });

  describe('POST /agents/enroll', () => {
    it('blocks enrollment in production when no enrollment secret is configured', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AGENT_ENROLLMENT_SECRET', '');

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'key-123',
              orgId: 'org-123',
              siteId: 'site-123',
              keySecretHash: null,
            }])
          })
        })
      } as any);

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'enroll-key',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe('Enrollment secret required');
    });

    it('allows enrollment in development without enrollment secret', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('AGENT_ENROLLMENT_SECRET', '');

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'key-123',
              orgId: 'org-123',
              siteId: 'site-123',
              keySecretHash: null,
            }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'key-123',
              key: 'hashed-enroll-key',
              orgId: 'org-123',
              siteId: 'site-123',
              usageCount: 1
            }])
          })
        })
      } as any);

      mockResolvedEnrollmentPartner();

      // Then checks for colliding devices:
      // db.select().from(devices).where(...).orderBy(devices.createdAt) — every
      // match, oldest first, no `.limit` (#2764).
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), {
            limit: vi.fn().mockResolvedValue([]),
            orderBy: vi.fn().mockResolvedValue([])
          }))
        })
      } as any);

      const tx = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'device-123',
              orgId: 'org-123',
              siteId: 'site-123',
              agentId: 'agent-new',
              hostname: 'agent-host',
              osType: 'linux',
              osVersion: '1.0',
              architecture: 'x86_64',
              agentVersion: '2.0',
              status: 'online'
            }])
          })
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              // #946: in-tx consume-key UPDATE must return one row to indicate
              // a successful claim. An empty array triggers the race-lost
              // sentinel and rolls back the device INSERT.
              returning: vi.fn().mockResolvedValue([{ id: 'key-123' }])
            })
          })
        })
      };
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as any));

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'enroll-key',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.agentId).toBeDefined();
      expect(body.deviceId).toBe('device-123');
      expect(body.authToken).toBeDefined();
      expect(body.orgId).toBe('org-123');
      expect(body.siteId).toBe('site-123');
      expect(body.config).toBeDefined();
    });

    it('requires the configured global enrollment secret when a key has no per-key secret', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AGENT_ENROLLMENT_SECRET', 'global-secret');

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'key-123',
              orgId: 'org-123',
              siteId: 'site-123',
              keySecretHash: null,
            }])
          })
        })
      } as any);

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'enroll-key',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Enrollment secret required' });
    });

    it('accepts the configured global enrollment secret when present', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AGENT_ENROLLMENT_SECRET', 'global-secret');

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'key-123',
              orgId: 'org-123',
              siteId: 'site-123',
              keySecretHash: null,
            }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'key-123',
              key: 'hashed-enroll-key',
              orgId: 'org-123',
              siteId: 'site-123',
              usageCount: 1
            }])
          })
        })
      } as any);

      mockResolvedEnrollmentPartner();

      // Colliding-device lookup: `.orderBy(devices.createdAt)`, no `.limit` (#2764).
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), {
            limit: vi.fn().mockResolvedValue([]),
            orderBy: vi.fn().mockResolvedValue([])
          }))
        })
      } as any);

      const tx = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'device-123',
              orgId: 'org-123',
              siteId: 'site-123',
              agentId: 'agent-new',
              hostname: 'agent-host',
              osType: 'linux',
              osVersion: '1.0',
              architecture: 'x86_64',
              agentVersion: '2.0',
              status: 'online'
            }])
          })
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              // #946: in-tx consume-key UPDATE must return one row to indicate
              // a successful claim. An empty array triggers the race-lost
              // sentinel and rolls back the device INSERT.
              returning: vi.fn().mockResolvedValue([{ id: 'key-123' }])
            })
          })
        })
      };
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as any));

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'enroll-key',
          enrollmentSecret: 'global-secret',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(201);
    });

    it('should reject invalid enrollment keys', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'bad-key',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(401);
    });

    it('accepts a matching per-key enrollment secret', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AGENT_ENROLLMENT_SECRET', '');

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'key-123',
              orgId: 'org-123',
              siteId: 'site-123',
              keySecretHash: createHash('sha256').update('per-key-secret').digest('hex'),
            }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'key-123',
              key: 'hashed-enroll-key',
              orgId: 'org-123',
              siteId: 'site-123',
              usageCount: 1,
            }])
          })
        })
      } as any);

      mockResolvedEnrollmentPartner();

      const tx = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'device-123',
              orgId: 'org-123',
              siteId: 'site-123',
              agentId: 'agent-new',
              hostname: 'agent-host',
              osType: 'linux',
              osVersion: '1.0',
              architecture: 'x86_64',
              agentVersion: '2.0',
              status: 'online'
            }])
          })
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              // #946: in-tx consume-key UPDATE must return one row to indicate
              // a successful claim. An empty array triggers the race-lost
              // sentinel and rolls back the device INSERT.
              returning: vi.fn().mockResolvedValue([{ id: 'key-123' }])
            })
          })
        })
      };
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as any));

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'enroll-key',
          enrollmentSecret: 'per-key-secret',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(201);
    });

    it('rejects a mismatched per-key enrollment secret', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AGENT_ENROLLMENT_SECRET', '');

      const incrementReturning = vi.fn().mockResolvedValue([{
        id: 'key-123',
        key: 'hashed-enroll-key',
        orgId: 'org-123',
        siteId: 'site-123',
        usageCount: 1,
      }]);

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'key-123',
              orgId: 'org-123',
              siteId: 'site-123',
              keySecretHash: createHash('sha256').update('per-key-secret').digest('hex'),
            }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: incrementReturning
          })
        })
      } as any);

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'enroll-key',
          enrollmentSecret: 'wrong-secret',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Invalid enrollment secret' });
      expect(incrementReturning).not.toHaveBeenCalled();
    });

    it('prefers the per-key secret over the configured global secret', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AGENT_ENROLLMENT_SECRET', 'global-secret');

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'key-123',
              orgId: 'org-123',
              siteId: 'site-123',
              keySecretHash: createHash('sha256').update('per-key-secret').digest('hex'),
            }])
          })
        })
      } as any);

      const res = await app.request('/agents/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentKey: 'enroll-key',
          enrollmentSecret: 'global-secret',
          hostname: 'agent-host',
          osType: 'linux',
          osVersion: '1.0',
          architecture: 'x86_64',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Invalid enrollment secret' });
    });
  });

  describe('POST /agents/:id/heartbeat', () => {
    it('rejects client-asserted watchdog role when authenticated as normal agent', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: lockableLimit([{
              id: 'device-123',
              agentId: 'agent-123',
              orgId: 'org-123'
            }])
          })
        })
      } as any);

      const res = await app.request('/agents/agent-123/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'watchdog',
          status: 'ok',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(401);
      const body = await res.json() as { code?: string; expected?: string; declared?: string };
      expect(body.code).toBe(ERROR_CODES.RE_ENROLLMENT_REQUIRED);
      expect(body.expected).toBe('agent');
      expect(body.declared).toBe('watchdog');
      expect(claimPendingCommandsForDevice).not.toHaveBeenCalled();
    });

    it('should return pending commands and store metrics', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: lockableLimit([{
                id: 'device-123',
                agentId: 'agent-123'
              }])
            })
          })
        } as any);

      vi.mocked(claimPendingCommandsForDevice).mockResolvedValueOnce([{
        id: 'cmd-1',
        type: 'script',
        payload: { scriptId: 'script-1' }
      }] as any);

      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        })
      } as any);

      const insertValues = vi.fn().mockResolvedValue(undefined);
      vi.mocked(db.insert).mockReturnValue({
        values: insertValues
      } as any);

      const res = await app.request('/agents/agent-123/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          metrics: {
            cpuPercent: 10,
            ramPercent: 20,
            ramUsedMb: 1024,
            diskPercent: 30,
            diskUsedGb: 100,
            diskActivityAvailable: true,
            diskReadBytes: 2048,
            diskWriteBytes: 1024,
            diskReadBps: 512,
            diskWriteBps: 256,
            diskReadOps: 12,
            diskWriteOps: 6
          },
          status: 'ok',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.commands).toHaveLength(1);
      expect(body.commands[0].id).toBe('cmd-1');
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
        diskActivityAvailable: true,
        diskReadBytes: BigInt(2048),
        diskWriteBytes: BigInt(1024),
        diskReadBps: BigInt(512),
        diskWriteBps: BigInt(256),
        diskReadOps: BigInt(12),
        diskWriteOps: BigInt(6),
      }));
    });

    it('returns deduplicated policy probe config updates', async () => {
      // The probe config build (#2129/#2131) now runs AFTER the heartbeat's
      // org-scoped block, so a positional once-mock queue is order-fragile.
      // Dispatch by table identity instead: devices → the device row,
      // organizations → the org-partner lookup, automation_policies → the
      // probe rules; everything else keeps the tolerant default chain.
      // Rows-per-table dispatch matching the default chain's shape exactly
      // (where() is BOTH awaitable and .limit/.orderBy chainable — several
      // resolvers await it directly).
      const rowsChain = (rows: unknown[]) => ({
        where: vi.fn(() => Object.assign(Promise.resolve(rows), {
          limit: vi.fn(() => lockableRows(rows)),
          orderBy: vi.fn(() => Object.assign(Promise.resolve(rows), {
            limit: vi.fn(() => lockableRows(rows))
          }))
        }))
      });
      const probePolicyRows = [
        {
          rules: [
            { type: 'registry_check', registryPath: 'HKLM\\SOFTWARE\\Policies\\Zeta', registryValueName: 'Enabled' },
            { type: 'config_check', configFilePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin' },
            { type: 'config_check', configFilePath: '/etc/breeze/agent.yaml', configKey: 'auth_token' }
          ]
        },
        {
          rules: [
            { type: 'registry_check', registry_path: 'HKLM\\SOFTWARE\\Policies\\Alpha', registry_value_name: 'Flag' },
            { type: 'config_check', configFilePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin' }
          ]
        }
      ];
      // Config-policy compliance rules (#11976): one new probe, one duplicate
      // of an automation-policy probe (case-insensitive) that must collapse.
      const complianceRuleRows = [
        {
          rules: [
            { type: 'registry_check', registryPath: 'HKLM\\SOFTWARE\\Policies\\Power', registryValueName: 'ACSettingIndex' },
            { type: 'registry_check', registryPath: 'hklm\\software\\policies\\zeta', registryValueName: 'enabled' }
          ]
        }
      ];
      // The probe config build (#2129/#2131) now runs AFTER the heartbeat's
      // org-scoped block, so a positional once-mock queue is order-fragile.
      // organizations intentionally falls through to the default chain ([]):
      // the probe build's org-partner lookup then resolves no partner
      // (org-only condition) and the org-settings resolvers keep emitting
      // their defaults, as before.
      // Only the handler's own device lookup (the FIRST devices select) gets
      // the device row — later resolver-internal devices reads must keep
      // seeing [] so they early-exit to their defaults, as they always did.
      let deviceLookupServed = false;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn((table: unknown) => {
          if (table === devicesTable && !deviceLookupServed) {
            deviceLookupServed = true;
            return rowsChain([{ id: 'device-123', agentId: 'agent-123', orgId: 'org-123' }]);
          }
          if (table === automationPoliciesTable) {
            return rowsChain(probePolicyRows);
          }
          // #11976: configuration-policy compliance rules feed the same
          // probe list (joined read: innerJoin → innerJoin → leftJoin → where).
          if (table === configPolicyComplianceRulesTable) {
            const joined = { innerJoin: vi.fn(() => joined), leftJoin: vi.fn(() => joined), ...rowsChain(complianceRuleRows) };
            return joined;
          }
          // default chain's from() ignores its argument (vi.fn with no params)
          return defaultSelectChain().from();
        })
      }) as any);

      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        })
      } as any);

      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockResolvedValue(undefined)
      } as any);

      const res = await app.request('/agents/agent-123/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          metrics: {
            cpuPercent: 10,
            ramPercent: 20,
            ramUsedMb: 1024,
            diskPercent: 30,
            diskUsedGb: 100
          },
          status: 'ok',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.configUpdate).toEqual({
        backup_server_url: '',
        ech_enabled: true,
        tpm_attestation_enabled: false,
        event_log_settings: {
          max_events_per_cycle: 100,
          collect_categories: ['security', 'hardware', 'application', 'system'],
          minimum_level: 'info',
          collection_interval_minutes: 15,
          application_providers: [],
        },
        policy_registry_state_probes: [
          { registry_path: 'HKLM\\SOFTWARE\\Policies\\Alpha', value_name: 'Flag' },
          { registry_path: 'HKLM\\SOFTWARE\\Policies\\Power', value_name: 'ACSettingIndex' },
          { registry_path: 'HKLM\\SOFTWARE\\Policies\\Zeta', value_name: 'Enabled' }
        ],
        policy_config_state_probes: [
          { file_path: '/etc/ssh/sshd_config', config_key: 'PermitRootLogin' }
        ],
        patch_source_settings: { exclusiveWindowsUpdate: false },
        feature_update_settings: { mode: 'block' },
        hardware_monitoring_settings: { enabled: true, poll_interval_minutes: 10, disk_health_interval_minutes: 60 },
        // #5511 W02: a resolved absent warranty policy delivers an explicit
        // false (the revoke-on-unassign contract), exactly like patch_source.
        warranty_settings: { hp_cmsl_enabled: false, hp_cmsl_mode: 'off', hp_cmsl_tiers: [] },
        // #10838: no wake_on_lan policy resolves to an explicit enabled false.
        wake_on_lan_settings: { enabled: false, configure_settings: false, firmware_writes: [], observe_vendors: [] },
        // Security remediation Wave 6, Task 9 — always sent (true or false),
        // mirroring AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID. Sending the explicit
        // false is what makes the switch reversible: an omitted key is a no-op
        // on the agent, so a bare toggle-off would never reach devices that
        // already persisted true. Do not "fix" this by removing the send; see
        // heartbeat.test.ts for the full rationale and coverage.
        require_manifest_signing_key_id: false
      });
    });

    it('should return 404 when device is missing', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: lockableLimit([])
          })
        })
      } as any);

      const res = await app.request('/agents/agent-404/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          metrics: {
            cpuPercent: 10,
            ramPercent: 20,
            ramUsedMb: 1024,
            diskPercent: 30,
            diskUsedGb: 100
          },
          status: 'ok',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(404);
    });

    it('queues a threshold filesystem scan when disk usage is high', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: lockableLimit([{
                id: 'device-123',
                agentId: 'agent-123',
                orgId: 'org-123',
                osType: 'windows'
              }])
            })
          })
        } as any);

      vi.mocked(claimPendingCommandsForDevice).mockResolvedValueOnce([{
        id: 'cmd-filesystem-1',
        type: 'filesystem_analysis',
        payload: { path: 'C:\\', trigger: 'threshold' }
      }] as any);

      const insertValues = vi.fn().mockResolvedValue(undefined);
      vi.mocked(db.insert).mockReturnValue({
        values: insertValues
      } as any);

      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        })
      } as any);

      const res = await app.request('/agents/agent-123/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          metrics: {
            cpuPercent: 20,
            ramPercent: 30,
            ramUsedMb: 2048,
            diskPercent: 92,
            diskUsedGb: 200
          },
          status: 'warning',
          agentVersion: '2.0'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.commands).toHaveLength(1);
      expect(body.commands[0].type).toBe('filesystem_analysis');
      expect(body.configUpdate).toEqual({
        backup_server_url: '',
        ech_enabled: true,
        tpm_attestation_enabled: false,
        event_log_settings: {
          max_events_per_cycle: 100,
          collect_categories: ['security', 'hardware', 'application', 'system'],
          minimum_level: 'info',
          collection_interval_minutes: 15,
          application_providers: [],
        },
        policy_registry_state_probes: [],
        policy_config_state_probes: [],
        patch_source_settings: { exclusiveWindowsUpdate: false },
        feature_update_settings: { mode: 'block' },
        hardware_monitoring_settings: { enabled: true, poll_interval_minutes: 10, disk_health_interval_minutes: 60 },
        warranty_settings: { hp_cmsl_enabled: false, hp_cmsl_mode: 'off', hp_cmsl_tiers: [] },
        wake_on_lan_settings: { enabled: false, configure_settings: false, firmware_writes: [], observe_vendors: [] },
        require_manifest_signing_key_id: false
      });
      expect(insertValues).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'filesystem_analysis',
          status: 'pending',
          payload: expect.objectContaining({
            trigger: 'threshold',
            path: 'C:\\'
          })
        })
      );
    });
  });

  describe('POST /agents/:id/commands/:commandId/pam-observations', () => {
    const receivedBody = {
      protocolVersion: 1,
      observation: {
        protocolVersion: 2,
        observationId: '10000000-0000-4000-8000-000000000001',
        actuationId: '20000000-0000-4000-8000-000000000001',
        generation: 1,
        state: 'received',
        observedAt: '2026-08-27T12:00:00.000Z',
        evidence: { bootId: 'boot-1' },
      },
    };

    it('requires a valid agent credential through the real agent router', async () => {
      vi.mocked(agentAuthMiddleware).mockImplementationOnce((c: any) =>
        c.json({ error: 'Invalid agent token' }, 401));

      const res = await app.request(
        '/agents/agent-123/commands/60000000-0000-4000-8000-000000000001/pam-observations',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(receivedBody),
        },
      );

      expect(res.status).toBe(401);
      expect(agentAuthMiddleware).toHaveBeenCalledTimes(1);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('rejects a watchdog credential through the primary-agent role gate', async () => {
      vi.mocked(agentAuthMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('agent', {
          installIncarnation: 1,
          deviceId: 'device-123',
          agentId: 'agent-123',
          orgId: 'org-123',
          siteId: 'site-123',
          role: 'watchdog',
        });
        return next();
      });

      const res = await app.request(
        '/agents/agent-123/commands/60000000-0000-4000-8000-000000000001/pam-observations',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(receivedBody),
        },
      );

      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('POST /agents/:id/commands/:commandId/result', () => {
    it('accepts non-UUID command IDs without querying device_commands', async () => {
      const res = await app.request('/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/commands/mon-test-123/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          durationMs: 15
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(db.select).not.toHaveBeenCalled();
    });

    // Regression for PR #435: agent IDs in the URL path are 64-char SHA-256
    // hex (cfg.AgentID), not UUIDs. Exercises the full agentRoutes mount so
    // the dispatch chain (`/:id/*` use → commandsRoutes → param validator)
    // is verified end-to-end against the production identifier format.
    it('accepts 64-char SHA-256 hex agent IDs end-to-end', async () => {
      const hexAgentId = 'ab3c20eddb470acffd33bbe00f25e0348e89298ab80cece542bb1fbf921e5776';
      const res = await app.request(`/agents/${hexAgentId}/commands/mon-test-456/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          durationMs: 25
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('should store command results', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  id: '33333333-3333-4333-8333-333333333333',
                  status: 'sent'
                }])
              })
            })
          } as any);

      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        })
      } as any);

      const res = await app.request('/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/commands/33333333-3333-4333-8333-333333333333/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          exitCode: 0,
          stdout: 'ok',
          durationMs: 1200
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('should return 404 for unknown commands', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/commands/44444444-4444-4444-8444-444444444444/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'failed',
          durationMs: 500
        })
      });

      expect(res.status).toBe(404);
    });

    it('rejects malformed critical verification payloads without downstream mutation', async () => {
      const updateWhere = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: '99999999-9999-4999-8999-999999999999' }])
      });
      const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);

      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '99999999-9999-4999-8999-999999999999',
              type: 'backup_verify',
              status: 'sent',
              payload: {},
              deviceId: 'device-123',
              createdAt: new Date()
            }])
          })
        })
      } as any);

      const res = await app.request('/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/commands/99999999-9999-4999-8999-999999999999/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          result: {
            filesVerified: 10
          }
        })
      });

      expect(res.status).toBe(200);
      expect(vi.mocked(processBackupVerificationResult)).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
        status: 'failed',
        result: expect.objectContaining({
          error: expect.stringContaining('Rejected malformed backup_verify result'),
        }),
      }));
    });

    it('persists threshold filesystem analysis command results', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  id: '55555555-5555-4555-8555-555555555555',
                  type: 'filesystem_analysis',
                  payload: { trigger: 'threshold' },
                  deviceId: 'device-123',
              createdAt: new Date()
            }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555' }])
          })
        })
      } as any);

      const res = await app.request('/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/commands/55555555-5555-4555-8555-555555555555/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          exitCode: 0,
          stdout: '{"summary":{"filesScanned":10}}',
          durationMs: 800
        })
      });

      expect(res.status).toBe(200);
      expect(saveFilesystemSnapshot).toHaveBeenCalled();
      // (deviceId, orgId, trigger, scanPath, payload) since W02 — scanPath is
      // index 3, so the payload moved to index 4.
      const [sfDeviceId, , sfTrigger, , sfPayload] =
        vi.mocked(saveFilesystemSnapshot).mock.calls[0]!;
      expect(sfDeviceId).toBe('device-123');
      expect(sfTrigger).toBe('threshold');
      expect(sfPayload).toEqual(expect.any(Object));
    });

    it('persists on-demand filesystem analysis command results', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  id: '66666666-6666-4666-8666-666666666666',
                  type: 'filesystem_analysis',
                  payload: { trigger: 'on_demand' },
                  deviceId: 'device-123',
              createdAt: new Date()
            }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: '66666666-6666-4666-8666-666666666666' }])
          })
        })
      } as any);

      const res = await app.request('/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/commands/66666666-6666-4666-8666-666666666666/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          exitCode: 0,
          stdout: '{"summary":{"filesScanned":42}}',
          durationMs: 750
        })
      });

      expect(res.status).toBe(200);
      expect(saveFilesystemSnapshot).toHaveBeenCalled();
      // (deviceId, orgId, trigger, scanPath, payload) since W02 — scanPath is
      // index 3, so the payload moved to index 4.
      const [sfDeviceId, , sfTrigger, , sfPayload] =
        vi.mocked(saveFilesystemSnapshot).mock.calls[0]!;
      expect(sfDeviceId).toBe('device-123');
      expect(sfTrigger).toBe('on_demand');
      expect(sfPayload).toEqual(expect.any(Object));
    });

    it('queues post-apply audit policy collection inside the request transaction', async () => {
      vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope: 'organization', orgId: 'org-123' } as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '77777777-7777-4777-8777-777777777777',
              type: 'apply_audit_policy_baseline',
              deviceId: 'device-123',
              createdAt: new Date()
            }]),
            for: vi.fn().mockResolvedValue([]) // the device row's key lock
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: '77777777-7777-4777-8777-777777777777' }])
          })
        })
      } as any);

      vi.mocked(queueCommandForExecution).mockResolvedValue({
        command: {
          id: '88888888-8888-4888-8888-888888888888',
          deviceId: 'device-123',
          type: 'collect_audit_policy',
          payload: {},
          status: 'pending',
          createdBy: null,
          createdAt: new Date(),
          executedAt: null,
          completedAt: null,
          result: null
        }
      } as any);

      const res = await app.request('/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/commands/77777777-7777-4777-8777-777777777777/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          exitCode: 0,
          stdout: '{"applied":1}',
          durationMs: 900
        })
      });

      expect(res.status).toBe(200);
      // runOutsideDbContext is called once, by the command lookup. #3530 moved the terminal
      // device_commands compare-and-set off its own outside+system transaction
      // and into the request-context savepoint it shares with the per-type
      // persistence (withDbTransaction) — still an explicit context, so the
      // #1375 invariant (no contextless device_commands write) holds.
      expect(vi.mocked(runOutsideDbContext)).toHaveBeenCalledTimes(1);
      // #14401: the follow-up row is written with the result, in a savepoint of
      // its own and no other context, for the agent's organization.
      expect(vi.mocked(withDbTransaction)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(withSystemDbAccessContext)).not.toHaveBeenCalled();
      expect(vi.mocked(queueCommandForExecution)).toHaveBeenCalledWith(
        'device-123',
        'collect_audit_policy',
        {},
        { preferHeartbeat: false, expectedOrgId: 'org-123', deferDelivery: true }
      );
      vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope: 'system' } as any);
    });
  });

  describe('PUT /agents/:id/patches', () => {
    it('accepts installed patches with empty installedAt values', async () => {
      // `.limit()` is the device read. Awaited directly, the same `where` is the
      // catalog pre-read, which runs on `db` before the store transaction
      // (#13958) and finds no existing row, so the key needs a grant.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), {
            limit: vi.fn().mockReturnValue({
              for: vi.fn().mockResolvedValue([{
                id: 'device-123',
                agentId: 'agent-123',
                osType: 'windows',
                orgId: 'org-123'
              }])
            })
          }))
        })
      } as any);

      const pendingInsertValues = vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: 'patch-1'
          }])
        })
      });

      const devicePatchInsertValues = vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockResolvedValue(undefined)
      });

      const tx = {
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(undefined)
          })
        }),
        // No existing device_patches row for this device+patch — the
        // installed-path version-aware flip (#2736) falls back to the global
        // patches.version, which this fixture (installedAt-null handling) does
        // not otherwise exercise. Awaited directly, the same `where` is the
        // catalog read (#13150) repeated after the grant; still no existing row.
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), {
              limit: vi.fn().mockResolvedValue([])
            }))
          })
        }),
        insert: vi.fn()
          .mockReturnValueOnce({
            values: pendingInsertValues
          })
          .mockReturnValueOnce({
            values: devicePatchInsertValues
          })
      };

      vi.mocked(db.transaction).mockImplementation(async (fn) => fn(tx as any));

      const res = await app.request('/agents/agent-123/patches', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patches: [],
          installed: [
            {
              name: 'Security Intelligence Update for Microsoft Defender',
              source: 'microsoft',
              category: 'definitions',
              installedAt: ''
            }
          ]
        })
      });

      expect(res.status).toBe(200);
      expect(devicePatchInsertValues).toHaveBeenCalledWith([
        expect.objectContaining({
          installedAt: null
        })
      ]);
    });
  });

  describe('PUT /agents/:id/changes', () => {
    it('accepts and stores change tracking payloads', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'device-123',
              agentId: 'agent-123',
              orgId: 'org-123'
            }])
          })
        })
      } as any);

      const returning = vi.fn().mockResolvedValue([{ id: 'change-1' }]);
      const onConflictDoNothing = vi.fn().mockReturnValue({
        returning
      });
      const insertValues = vi.fn().mockReturnValue({
        onConflictDoNothing
      });
      vi.mocked(db.insert).mockReturnValue({
        values: insertValues
      } as any);

      const res = await app.request('/agents/agent-123/changes', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          changes: [
            {
              timestamp: '2026-02-21T19:00:00Z',
              changeType: 'software',
              changeAction: 'updated',
              subject: 'Google Chrome',
              beforeValue: { version: '121.0.0' },
              afterValue: { version: '122.0.0' }
            }
          ]
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.count).toBe(1);
      expect(insertValues).toHaveBeenCalledWith([
        expect.objectContaining({
          deviceId: 'device-123',
          orgId: 'org-123',
          changeType: 'software',
          changeAction: 'updated',
          subject: 'Google Chrome'
        })
      ]);
      expect(onConflictDoNothing).toHaveBeenCalledTimes(1);
      expect(returning).toHaveBeenCalledTimes(1);
    });
  });
});
