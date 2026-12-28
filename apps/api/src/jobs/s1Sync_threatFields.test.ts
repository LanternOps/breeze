/**
 * #14971: threats as SentinelOne API v2.1 sends them (agent id under
 * `agentRealtimeInfo`, the rest under `threatInfo`, top-level `mitigationStatus`
 * an array of action reports), through the REAL client and the sync. Only the
 * HTTP call, the database and the event bus are replaced. All values are invented.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { safeFetchMock, publishEventMock } = vi.hoisted(() => ({
  safeFetchMock: vi.fn(),
  publishEventMock: vi.fn().mockResolvedValue(undefined),
}));

let selectResults: Array<unknown[] | (() => unknown[])> = [];
const insertedThreats: Array<Record<string, unknown>> = [];

function chain(result: unknown, onValues?: (rows: Array<Record<string, unknown>>) => void) {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'limit', 'for', 'set', 'returning', 'onConflictDoUpdate']) {
    c[m] = vi.fn(() => c);
  }
  c.values = vi.fn((rows: Array<Record<string, unknown>>) => {
    onValues?.(rows);
    return c;
  });
  c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return c;
}

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      const next = selectResults.shift() ?? [];
      return chain(typeof next === 'function' ? next() : next);
    }),
    insert: vi.fn(() => chain([{ id: 'row' }], (rows) => insertedThreats.push(...rows))),
    update: vi.fn(() => chain(undefined)),
  },
  withSystemDbAccessContext: <T>(fn: () => T): T => fn(),
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
}));
vi.mock('../services/urlSafety', () => ({ safeFetch: safeFetchMock }));
vi.mock('../services/secretCrypto', () => ({ decryptForColumn: () => 'token', encryptSecret: (v: string) => v }));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/eventBus', () => ({ publishEvent: publishEventMock }));
vi.mock('../services/sentinelOne/metrics', () => ({
  recordS1ActionDispatch: vi.fn(),
  recordS1ActionPollTransition: vi.fn(),
  recordS1SyncRun: vi.fn(),
}));

const { processSyncIntegration } = await import('./s1Sync');

const LAST_THREAT_SYNC = new Date(Date.now() - 5 * 60_000);
const RECENT = new Date(Date.now() - 60_000).toISOString();
const OLD = '2026-03-02T08:00:00.000Z';

function v21Threat(threatInfo: Record<string, unknown> = {}, id = 'threat-1'): Record<string, unknown> {
  return {
    id,
    agentRealtimeInfo: { agentId: 'agent-1', siteId: 'site-1', agentComputerName: 'WS-EXAMPLE' },
    agentDetectionInfo: { agentUuid: 'uuid-1', siteId: 'site-1' },
    indicators: [],
    mitigationStatus: [{ action: 'quarantine', status: 'success', latestReport: null }],
    threatInfo: {
      threatName: 'example.exe',
      classification: 'Malware',
      confidenceLevel: 'malicious',
      filePath: '\\Device\\HarddiskVolume3\\Temp\\example.exe',
      originatorProcess: 'explorer.exe',
      mitigationStatus: 'not_mitigated',
      incidentStatus: 'unresolved',
      createdAt: RECENT,
      identifiedAt: RECENT,
      updatedAt: RECENT,
      ...threatInfo,
    },
  };
}

async function sync(records: unknown[], position: Date | null = LAST_THREAT_SYNC) {
  const managementUrl = 'https://example.sentinelone.net';
  const locked = [{ isActive: true, managementUrl, threatsReadUntil: position, threatsReadConsole: managementUrl, threatsNewsSince: position }];
  const sites = [{ id: 'map-1', s1SiteId: 'site-1', orgId: 'org-1', coveredForOrg: 'org-1' }];
  selectResults = [
    [{
      id: 'int-1', partnerId: 'partner-1', managementUrl,
      apiTokenEncrypted: 'enc', isActive: true, lastSyncAt: new Date(),
    }],
    locked, sites, // before the read
    locked, sites, // after it
    [{ s1AgentId: 'agent-1', orgId: 'org-1', deviceId: 'device-1' }],
    // No threat is stored yet, whatever the number of batches; then the waiting ones.
    ...Array.from({ length: Math.ceil(records.length / 300) }, () => []),
    () => insertedThreats
      .filter((t) => t.detectionAnnouncedAt === null)
      .map((t) => ({ ...t, id: t.s1ThreatId, claimedAt: null, reportedAt: (t.details as { reportedAt: string }).reportedAt })),
  ];
  safeFetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: records, pagination: {} }) });
  return processSyncIntegration({
    type: 'sync-integration', integrationId: 'int-1', syncAgents: false, syncThreats: true,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  insertedThreats.length = 0;
});

describe('threat sync with SentinelOne v2.1 records', () => {
  it('stores the threat with the values the vendor sent, for the organization of its site and the device of its agent', async () => {
    await sync([v21Threat({ identifiedAt: OLD })]);

    expect(insertedThreats).toEqual([expect.objectContaining({
      s1ThreatId: 'threat-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      threatName: 'example.exe',
      classification: 'Malware',
      severity: 'high',
      processName: 'explorer.exe',
      filePath: '\\Device\\HarddiskVolume3\\Temp\\example.exe',
      status: 'active',
      detectedAt: new Date(OLD),
      resolvedAt: null,
    })]);
  });

  it('still skips a threat whose site is not mapped', async () => {
    const result = await sync([{ ...v21Threat(), agentRealtimeInfo: { agentId: 'agent-1', siteId: 'site-unmapped' } }]);

    expect(result.fetchedThreats).toBe(1);
    expect(result.upsertedThreats).toBe(0);
    expect(insertedThreats).toEqual([]);
  });

  it.each([
    ['not_mitigated', 'resolved', 'resolved'],
    ['not_mitigated', 'in_progress', 'in_progress'],
    ['mitigated', 'unresolved', 'resolved'],
    ['marked_as_benign', 'unresolved', 'resolved'],
  ])('stores mitigation "%s" with incident "%s" as %s', async (mitigationStatus, incidentStatus, expected) => {
    await sync([v21Threat({ mitigationStatus, incidentStatus })]);
    expect(insertedThreats[0]!.status).toBe(expected);
  });

  it('dates a resolved threat with the last change at the vendor, and leaves an open one undated', async () => {
    await sync([
      v21Threat({ mitigationStatus: 'mitigated', updatedAt: OLD }, 'done'),
      v21Threat({ updatedAt: OLD }, 'open'),
    ]);
    expect(insertedThreats.map((t) => [t.s1ThreatId, t.resolvedAt])).toEqual([
      ['done', new Date(OLD)],
      ['open', null],
    ]);
  });
});

describe('s1.threat_detected', () => {
  it('announces a new active threat', async () => {
    await sync([v21Threat()]);
    expect(publishEventMock).toHaveBeenCalledTimes(1);
    expect(publishEventMock).toHaveBeenCalledWith(
      's1.threat_detected', 'org-1',
      expect.objectContaining({ s1ThreatId: 'threat-1', severity: 'high', deviceId: 'device-1', detectedAt: RECENT }),
      's1-sync-worker',
    );
  });

  it('announces a threat that reached the console after the last sync though the agent saw it before', async () => {
    await sync([v21Threat({ identifiedAt: OLD, createdAt: RECENT })]);
    expect(publishEventMock).toHaveBeenCalledTimes(1);
  });

  it('announces a threat once when it changed while the pages were read, with its newest state', async () => {
    await sync([v21Threat({ threatName: 'first' }), v21Threat({ threatName: 'second', updatedAt: new Date().toISOString() })]);
    expect(insertedThreats.map((t) => t.threatName)).toEqual(['second']);
    expect(publishEventMock).toHaveBeenCalledTimes(1);
  });

  it('stays silent when hundreds of old active threats are read again, and announces only the new one', async () => {
    const old = Array.from({ length: 400 }, (_, i) =>
      v21Threat({ createdAt: OLD, identifiedAt: OLD }, `old-${i}`));

    await sync([...old, v21Threat({}, 'new')], null);

    expect(insertedThreats).toHaveLength(401);
    expect(publishEventMock.mock.calls.map((call) => call[2].s1ThreatId)).toEqual(['new']);
  });
});

describe('which threats are asked for', () => {
  const askedSince = () => new URL(safeFetchMock.mock.calls[0]![0] as string).searchParams.get('updatedAt__gte');

  it('asks for threats changed since the reading position, not since the last sync of any kind', async () => {
    await sync([]);
    expect(askedSince()).toBe(LAST_THREAT_SYNC.toISOString());
  });

  it('asks for all threats when no threat sync has completed yet', async () => {
    await sync([], null);
    expect(askedSince()).toBeNull();
  });
});
