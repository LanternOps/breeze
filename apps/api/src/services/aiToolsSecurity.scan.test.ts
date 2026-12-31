/**
 * #6268 (W05-11): the AI `security_scan scan` action starts the scan through
 * the shared `startDeviceScan` (the "Scan now" route's service) instead of
 * dispatching a raw command and waiting on the agent. The other device actions
 * stay on aiExecuteCommand.
 */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_c: unknown, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./aiTools', () => ({ verifyDeviceAccess: vi.fn(async () => ({ device: { id: 'dev-1' } })) }));
const phase = vi.hoisted(() => ({ open: false }));
vi.mock('./aiToolDbContext', () => ({
  inToolDbPhase: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => {
    phase.open = true;
    try {
      return await fn();
    } finally {
      phase.open = false;
    }
  }),
}));
vi.mock('./securityPosture', () => ({
  getLatestSecurityPostureForDevice: vi.fn(),
  listLatestSecurityPosture: vi.fn(),
  getSecurityPostureCounts: vi.fn(),
}));
vi.mock('./eventBus', () => ({ publishEvent: vi.fn() }));
vi.mock('./aiDispatch', () => ({
  aiExecuteCommand: vi.fn(),
  aiQueueCommand: vi.fn(),
  requireAiOrigin: (a: { aiOrigin?: unknown }) => {
    if (!a.aiOrigin) throw new Error('no aiOrigin');
    return a.aiOrigin;
  },
}));
vi.mock('./sensitiveDataKeys', () => ({ resolveSensitiveDataKeySelection: vi.fn() }));
vi.mock('./securityScanStart', () => ({ startDeviceScan: vi.fn() }));

import { aiExecuteCommand } from './aiDispatch';
import { db } from '../db';
import { startDeviceScan } from './securityScanStart';
import { registerSecurityTools } from './aiToolsSecurity';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const DEVICE = '44444444-4444-4444-8444-444444444444';
const aiOrigin = { kind: 'ai_assistant', sessionId: 's-1' };
const auth = { user: { id: 'u-1' }, orgId: 'org-1', scope: 'organization', aiOrigin } as unknown as AuthContext;

function tool(): AiTool {
  const reg = new Map<string, AiTool>();
  registerSecurityTools(reg);
  return reg.get('security_scan')!;
}

beforeEach(() => { vi.clearAllMocks(); });

describe('security_scan scan → startDeviceScan (#6268)', () => {
  it('creates a security_scans row through startDeviceScan with aiOrigin and returns its id', async () => {
    let calledInPhase: boolean | undefined;
    vi.mocked(startDeviceScan).mockImplementation(async () => {
      calledInPhase = phase.open;
      return {
        ok: true,
        scan: {
          id: 'scan-1', deviceId: DEVICE, deviceName: 'WS-01', orgId: 'org-1', scanType: 'quick', status: 'queued',
          startedAt: '2026-10-24T00:00:00.000Z', queueExpiresAt: '2026-10-25T00:00:00.000Z',
        },
      };
    });
    const out = JSON.parse(await tool().handler({ action: 'scan', deviceId: DEVICE }, auth));
    expect(out).toEqual({ scanId: 'scan-1', status: 'queued', deviceName: 'WS-01', scanType: 'quick' });
    expect(startDeviceScan).toHaveBeenCalledWith(auth, { deviceId: DEVICE, scanType: 'quick', mfaSatisfied: false, aiOrigin });
    // #10057 gap 2: startDeviceScan owns its caller-scoped transaction (the row
    // must commit before its claim job is enqueued), so the handler opens none.
    expect(calledInPhase).toBe(false);
    expect(aiExecuteCommand).not.toHaveBeenCalled();
  });

  it('surfaces a remote-tools policy deny (403) and creates nothing else', async () => {
    vi.mocked(startDeviceScan).mockResolvedValue({ ok: false, status: 403, error: 'AI remote tools policy denies security_scan on this device' });
    const out = JSON.parse(await tool().handler({ action: 'scan', deviceId: DEVICE }, auth));
    expect(out).toEqual({ error: 'AI remote tools policy denies security_scan on this device', status: 403 });
    expect(aiExecuteCommand).not.toHaveBeenCalled();
  });

  it('scan is self-managed again (#10057 gap 2: the service commits its own row), without waiting on the device', () => {
    expect(tool().selfManagedDbContext).toEqual(['scan', 'status', 'quarantine', 'remove', 'restore']);
  });

  it('status still dispatches through aiExecuteCommand', async () => {
    vi.mocked(aiExecuteCommand).mockResolvedValue({ status: 'completed' } as never);
    await tool().handler({ action: 'status', deviceId: DEVICE }, auth);
    expect(aiExecuteCommand).toHaveBeenCalledWith(auth, 'security_scan', DEVICE, 'security_collect_status', {}, expect.anything());
    expect(startDeviceScan).not.toHaveBeenCalled();
  });
});

describe('security_scan threat actions send what the threat routes send', () => {
  const THREAT = '55555555-5555-4555-8555-555555555555';
  const ROW = {
    id: THREAT, threatName: 'EICAR', threatType: 'malware', severity: 'high', filePath: '/home/ana/x.com',
    status: 'quarantined', details: { quarantinedTo: '/q/x-1.bqz' }, agentVersion: '0.134.0',
  };
  const PAYLOAD = { threatId: THREAT, path: '/home/ana/x.com', name: 'EICAR', threatType: 'malware', severity: 'high' };

  function queueThreatLookup(over: Record<string, unknown> | null = {}) {
    let inPhase: boolean | undefined;
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: async () => {
              inPhase = phase.open;
              return over ? [{ ...ROW, ...over }] : [];
            },
          }),
        }),
      }),
    } as never);
    return () => inPhase;
  }
  const run = async (action: string, threatId: string = THREAT) => JSON.parse(await tool().handler({ action, deviceId: DEVICE, threatId }, auth));

  it.each(['quarantine', 'remove', 'restore'])('%s of a threat that is not on the device queues nothing', async (action) => {
    queueThreatLookup(null);
    expect(await run(action)).toEqual({ error: 'Threat not found on this device' });
    expect(aiExecuteCommand).not.toHaveBeenCalled();
  });

  it('a threat id that is not a UUID queues nothing and reads nothing', async () => {
    expect(await run('remove', 'not-a-uuid')).toEqual({ error: 'Threat not found on this device' });
    expect(db.select).not.toHaveBeenCalled();
    expect(aiExecuteCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['quarantine', { status: 'detected', details: null }, {}],
    ['remove', { status: 'detected', details: null }, {}],
    ['restore', {}, { quarantinedPath: '/q/x-1.bqz', originalPath: '/home/ana/x.com' }],
  ] as const)('%s sends the file and what the threat is, after a lookup inside the tool phase', async (action, over, places) => {
    const lookedUpInPhase = queueThreatLookup(over);
    vi.mocked(aiExecuteCommand).mockResolvedValue({ status: 'completed' } as never);
    await run(action);
    expect(lookedUpInPhase()).toBe(true);
    expect(aiExecuteCommand).toHaveBeenCalledWith(
      auth, 'security_scan', DEVICE, `security_threat_${action}`, { ...PAYLOAD, ...places }, expect.anything(),
    );
  });

  it.each(['quarantine', 'remove'].flatMap((action) => ['quarantined', 'removed', 'allowed'].map((status) => [action, status] as const)))(
    '%s of a threat that is %s answers THREAT_NOT_ACTIVE and queues nothing', async (action, status) => {
      queueThreatLookup({ status });
      expect(await run(action)).toEqual({ error: expect.stringContaining('not active any more'), code: 'THREAT_NOT_ACTIVE' });
      expect(aiExecuteCommand).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['THREAT_NOT_QUARANTINED', { status: 'detected' }],
    ['QUARANTINED_FILE_LOCATION_UNKNOWN', { details: {} }],
    ['RESTORE_AGENT_UPDATE_REQUIRED', { agentVersion: '0.133.0' }],
  ])('restore answers %s like the route and queues nothing', async (code, over) => {
    queueThreatLookup(over);
    expect(await run('restore')).toMatchObject({ error: expect.any(String), code });
    expect(aiExecuteCommand).not.toHaveBeenCalled();
  });
});

describe('security_scan vulnerabilities', () => {
  it('counts the restored threats apart from the removed ones', async () => {
    const answers: unknown[][] = [[{ id: 't-1', status: 'allowed' }, { id: 't-2', status: 'removed' }], [{ count: 5 }], [{ removed: 1, restored: 2 }]];
    const asked: Array<Record<string, unknown>> = [];
    vi.mocked(db.select).mockImplementation(((fields: Record<string, unknown>) => {
      asked.push(fields);
      const rows = answers.shift() ?? [];
      const query = { from: () => query, where: () => query, orderBy: () => query, limit: () => query, then: (done: (value: unknown) => unknown) => done(rows) };
      return query;
    }) as never);
    const out = JSON.parse(await tool().handler({ action: 'vulnerabilities', deviceId: DEVICE }, auth) as string);
    expect(out.summary).toMatchObject({ removed: 1, restored: 2 });
    expect(out.threats).toEqual([{ id: 't-1', status: 'restored' }, { id: 't-2', status: 'removed' }]);
    // `allowed` is what a restore stores.
    const text = (field: string) => new PgDialect().sqlToQuery(asked[2]![field] as SQL).sql;
    expect(text('restored')).toContain("= 'allowed'");
    expect(text('removed')).toContain("= 'removed'");
  });
});
