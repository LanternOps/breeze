import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// #13612 — the agent report routes open ONE short org-scoped
// withDbAccessContext around their database work, instead of running inside
// agentAuthMiddleware's request-long wrap (which held a pooled connection
// across body parsing, event publishing, audit writes and response building:
// the #1105 shape). This is the handler-side half of the contract; the
// middleware-side half (each action opts out of the wrap) lives in
// middleware/agentAuth.test.ts.
//
// Depth tracking: the mocked withDbAccessContext counts how many context
// callbacks are on the stack. Every database statement and every service that
// writes through the ambient `db` must run at depth 1 (inside the route's own
// context); event publishing, audit writes and work that opens its own
// connection must run at depth 0 (after the route's context has committed).

const track = vi.hoisted(() => ({
  depth: 0,
  contexts: [] as unknown[],
  dbOps: [] as Array<{ op: string; depth: number }>,
  calls: [] as Array<{ name: string; depth: number }>,
  /** The device read finds no row. */
  noDevice: false,
  /** This statement kind rejects with a database error. */
  failOp: null as null | string,
}));

function record(name: string): void {
  track.calls.push({ name, depth: track.depth });
}

vi.mock('../../db', async () => {
  const schema = await vi.importActual<typeof import('../../db/schema')>('../../db/schema');
  const deviceRow = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    agentId: 'agent-001',
    hostname: 'box-1',
    agentVersion: '1.0.0',
    osType: 'linux',
    managementPosture: null,
  };

  // A chainable stand-in for drizzle: every builder method returns the chain;
  // awaiting it records the statement at the current context depth.
  function chain(op: string): unknown {
    let table: unknown;
    const target: Record<string, unknown> = {};
    const proxy: unknown = new Proxy(target, {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            track.dbOps.push({ op, depth: track.depth });
            if (track.failOp === op) return Promise.reject(new Error(`${op} failed`)).then(resolve, reject);
            const rows = op === 'select' ? (table === schema.devices && !track.noDevice ? [deviceRow] : []) : [];
            return Promise.resolve(rows).then(resolve, reject);
          };
        }
        return (...args: unknown[]) => {
          if (prop === 'from') table = args[0];
          return proxy;
        };
      },
    });
    return proxy;
  }

  const fakeDb: Record<string, unknown> = {
    select: () => chain('select'),
    insert: () => chain('insert'),
    update: () => chain('update'),
    delete: () => chain('delete'),
    execute: () => chain('execute'),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      track.dbOps.push({ op: 'transaction', depth: track.depth });
      return fn(fakeDb);
    },
  };

  return {
    db: fakeDb,
    withDbAccessContext: vi.fn(async (ctx: unknown, fn: () => Promise<unknown>) => {
      track.contexts.push(ctx);
      track.depth += 1;
      try {
        return await fn();
      } finally {
        track.depth -= 1;
      }
    }),
    withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    runAfterDbContextCommit: vi.fn(() => record('runAfterDbContextCommit')),
    runAfterDbContextExit: vi.fn(() => record('runAfterDbContextExit')),
  };
});

vi.mock('../../services/eventBus', () => ({
  publishEvent: vi.fn(async () => { record('publishEvent'); return 'event-1'; }),
}));
vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(() => record('writeAuditEvent')),
}));
vi.mock('../metrics', () => ({ recordAgentIngestSubmission: vi.fn() }));
vi.mock('../../services/callerVerification/loginObservation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/callerVerification/loginObservation')>()),
  observeSessionPrincipal: vi.fn(async () => record('observeSessionPrincipal')),
}));
vi.mock('../../services/defenderDetections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/defenderDetections')>()),
  upsertDefenderDetections: vi.fn(async () => {
    record('upsertDefenderDetections');
    return 1;
  }),
}));
vi.mock('../../services/inventoryChildSync', () => ({
  syncDeviceDisks: vi.fn(async () => record('syncDeviceDisks')),
  syncDeviceNetwork: vi.fn(async () => record('syncDeviceNetwork')),
  writeHardwareReport: vi.fn(async () => record('writeHardwareReport')),
}));
vi.mock('../../services/deviceVolumeHistory', () => ({
  recordDeviceVolumeUsageIsolated: vi.fn(async () => record('recordDeviceVolumeUsageIsolated')),
}));
vi.mock('../../services/softwareInventoryObservations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/softwareInventoryObservations')>()),
  ingestSoftwareInventoryReport: vi.fn(async () => {
    record('ingestSoftwareInventoryReport');
    return {
      observationId: 'obs-1',
      acceptedForInventory: true,
      absenceResolutionEligible: true,
      reasonCode: 'accepted_complete',
      visibleItemCount: 1,
    };
  }),
}));
vi.mock('../../services/agentOwnDeviceRow', () => ({
  updateOwnDeviceRow: vi.fn(async () => { record('updateOwnDeviceRow'); return [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }]; }),
  ownDeviceRowChangedHands: vi.fn(async () => false),
}));
vi.mock('../../services/remoteToolAlerts/alerts', () => ({
  raiseRemoteToolAppearedAlerts: vi.fn(async () => ({ raised: [], held: [], failed: [], suppressedByMaintenance: false })),
}));
vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  upsertSecurityStatusForDevice: vi.fn(async () => {
    record('upsertSecurityStatusForDevice');
    return { provider: 'windows_defender', threatCount: 0 };
  }),
}));

import { withDbAccessContext } from '../../db';
import { updateOwnDeviceRow } from '../../services/agentOwnDeviceRow';
import { processSampleRoutes } from './processSample';
import { agentSecurityRoutes } from './security';
import { sessionsRoutes } from './sessions';
import { inventoryRoutes } from './inventory';
import { connectionsRoutes } from './connections';
import { stateRoutes } from './state';

const AGENT_ID = 'agent-001';
const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PARTNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const EXPECTED_CONTEXT = {
  scope: 'organization',
  orgId: ORG_ID,
  accessibleOrgIds: [ORG_ID],
  accessiblePartnerIds: [],
  currentPartnerId: PARTNER_ID,
};

function app(): Hono {
  const a = new Hono();
  // Stands in for agentAuthMiddleware on a self-managed route: it sets the
  // agent context and opens NO request-long transaction.
  a.use('*', async (c, next) => {
    c.set('agent', {
      deviceId: DEVICE_ID,
      agentId: AGENT_ID,
      orgId: ORG_ID,
      siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      partnerId: PARTNER_ID,
      role: 'agent',
      isPreAssignment: false,
    } as never);
    await next();
  });
  for (const routes of [processSampleRoutes, agentSecurityRoutes, sessionsRoutes, inventoryRoutes, connectionsRoutes, stateRoutes]) {
    a.route('/agents', routes);
  }
  return a;
}

interface Case {
  action: string;
  method: 'POST' | 'PUT';
  body: unknown;
  /** Services that write through the ambient db: must run inside the route's context. */
  inside: string[];
  /** Work that must run after the route's context has closed. */
  outside: string[];
  /** The route's statements run on another connection (its own context), so none at depth 1 are required. */
  noAmbientStatements?: boolean;
}

const now = () => new Date().toISOString();

const CASES: Case[] = [
  {
    action: 'process-sample', method: 'POST',
    body: { timestamp: now(), processes: [{ name: 'sshd', pid: 1, cpu: 0.5, ramMb: 10 }] },
    inside: [], outside: [],
  },
  {
    action: 'security/status', method: 'PUT',
    body: { provider: 'windows_defender', threatCount: 0 },
    inside: ['upsertSecurityStatusForDevice'],
    // The first report for a device changes provider: an audit row.
    outside: ['writeAuditEvent'],
  },
  {
    action: 'security/detections', method: 'PUT',
    body: { detections: [{ detectionId: '{D1}', threatName: 'Trojan:Win32/Test', statusId: 3 }] },
    inside: ['upsertDefenderDetections'],
    outside: ['writeAuditEvent'],
  },
  {
    action: 'sessions', method: 'PUT',
    body: {
      sessions: [{
        username: 'alice', sessionType: 'console', sessionId: '1', isActive: true,
        principal: { sid: 'S-1-5-21-1-2-3-1001', username: 'alice', upn: 'alice@example.com' },
      }],
      events: [{ type: 'login', username: 'alice', sessionType: 'console', sessionId: '1' }],
    },
    inside: ['observeSessionPrincipal'],
    outside: ['publishEvent'],
  },
  {
    action: 'software', method: 'PUT',
    body: { software: [{ name: 'openssl', version: '3.0.13' }] },
    inside: [],
    // The ingest opens its own system context on its own connection; it must
    // not start while this route's org context still holds one.
    outside: ['ingestSoftwareInventoryReport'],
  },
  {
    action: 'disks', method: 'PUT',
    body: { disks: [{ mountPoint: '/', device: '/dev/sda1', fsType: 'ext4', totalGb: 500, usedGb: 200, freeGb: 300, usedPercent: 40, health: 'healthy' }] },
    inside: ['syncDeviceDisks', 'recordDeviceVolumeUsageIsolated'], outside: [],
  },
  {
    action: 'network', method: 'PUT',
    body: { adapters: [{ interfaceName: 'eth0', macAddress: '02:42:00:00:00:01', ipAddress: '10.0.0.2', ipType: 'ipv4', isPrimary: true }], vpns: [] },
    inside: ['updateOwnDeviceRow', 'syncDeviceNetwork'], outside: [],
  },
  {
    action: 'connections', method: 'PUT',
    body: { connections: [{ protocol: 'tcp', localAddr: '10.0.0.2', localPort: 22, remoteAddr: '10.0.0.1', remotePort: 40000, state: 'ESTABLISHED', pid: 1, processName: 'sshd' }] },
    inside: [], outside: [],
  },
  {
    action: 'registry-state', method: 'PUT',
    body: { entries: [{ registryPath: 'HKLM\\Software\\Test', valueName: 'v', valueData: '1', valueType: 'REG_SZ' }], replace: true },
    inside: [], outside: [],
  },
  {
    action: 'config-state', method: 'PUT',
    body: { entries: [{ filePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin', configValue: 'no' }], replace: true },
    inside: [], outside: [],
  },
  {
    action: 'management/posture', method: 'PUT',
    body: {
      collectedAt: now(), scanDurationMs: 100, categories: {},
      identity: { joinType: 'none', azureAdJoined: false, domainJoined: false, workplaceJoined: false, source: 'test' },
    },
    inside: ['updateOwnDeviceRow'],
    // No stored posture yet, so the identity counts as changed: an audit row.
    outside: ['writeAuditEvent'],
  },
];

describe('#13612 agent report routes open one short org-scoped DB context of their own', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    track.depth = 0;
    track.contexts.length = 0;
    track.dbOps.length = 0;
    track.calls.length = 0;
    track.noDevice = false;
    track.failOp = null;
  });

  it.each(CASES)('$method /agents/:id/$action', async ({ action, method, body, inside, outside, noAmbientStatements }) => {
    const res = await app().request(`/agents/${AGENT_ID}/${action}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);

    // Exactly one context, with the scope agentAuthMiddleware's wrap used.
    expect(vi.mocked(withDbAccessContext)).toHaveBeenCalledTimes(1);
    expect(track.contexts[0]).toEqual(EXPECTED_CONTEXT);

    // Every ambient-db statement ran inside it.
    if (!noAmbientStatements) expect(track.dbOps.length).toBeGreaterThan(0);
    expect(track.dbOps.filter((s) => s.depth !== 1), JSON.stringify(track.dbOps)).toEqual([]);

    for (const name of inside) {
      const seen = track.calls.filter((call) => call.name === name);
      expect(seen.length, `${name} was not called`).toBeGreaterThan(0);
      expect(seen.every((call) => call.depth === 1), `${name} ran outside the route's context`).toBe(true);
    }
    for (const name of outside) {
      const seen = track.calls.filter((call) => call.name === name);
      expect(seen.length, `${name} was not called`).toBeGreaterThan(0);
      expect(seen.every((call) => call.depth === 0), `${name} ran while the route's context was open`).toBe(true);
    }
  });

  // process-sample writes from the auth context and reads no device row.
  it.each(CASES.filter((c) => c.action !== 'process-sample'))(
    '$method /agents/:id/$action answers 404 for a missing device, after its context, with nothing published',
    async ({ action, method, body }) => {
      track.noDevice = true;
      const res = await app().request(`/agents/${AGENT_ID}/${action}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(404);
      expect(vi.mocked(withDbAccessContext)).toHaveBeenCalledTimes(1);
      expect(track.depth).toBe(0);
      const sideEffects = track.calls.filter((call) =>
        ['publishEvent', 'writeAuditEvent', 'ingestSoftwareInventoryReport', 'runAfterDbContextCommit'].includes(call.name));
      expect(sideEffects).toEqual([]);
    },
  );

  it('connections: a failed insert unwinds the context and surfaces a 500', async () => {
    track.failOp = 'insert';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await app().request(`/agents/${AGENT_ID}/connections`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASES.find((c) => c.action === 'connections')!.body),
    });
    expect(res.status).toBe(500);
    expect(vi.mocked(withDbAccessContext)).toHaveBeenCalledTimes(1);
    expect(track.depth).toBe(0);
  });

  it('management/posture: a failed write is answered 500 after the context unwinds, with no audit and no alert', async () => {
    vi.mocked(updateOwnDeviceRow).mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await app().request(`/agents/${AGENT_ID}/management/posture`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASES.find((c) => c.action === 'management/posture')!.body),
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to save management posture' });
    expect(track.depth).toBe(0);
    expect(track.calls.filter((call) => call.name === 'writeAuditEvent' || call.name === 'runAfterDbContextCommit')).toEqual([]);
  });

  it('opens no context for a request it refuses before any database work (path agent id mismatch)', async () => {
    const res = await app().request('/agents/some-other-agent/process-sample', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timestamp: now(), processes: [] }),
    });
    expect(res.status).toBe(403);
    expect(vi.mocked(withDbAccessContext)).not.toHaveBeenCalled();
  });

  it('opens no context for a body that fails validation', async () => {
    const res = await app().request(`/agents/${AGENT_ID}/disks`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disks: 'not-an-array' }),
    });
    expect(res.status).toBe(400);
    expect(vi.mocked(withDbAccessContext)).not.toHaveBeenCalled();
  });
});
