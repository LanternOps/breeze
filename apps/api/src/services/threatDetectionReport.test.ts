import { beforeEach, describe, expect, it, vi } from 'vitest';

// #12726: every integration behind these fixtures' agent rows is connected.
// The disconnected case runs on real Postgres in
// edrCoverageDisconnectedIntegration.integration.test.ts.
vi.mock('./securityIntegrationDisconnect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./securityIntegrationDisconnect')>()),
  activeIntegrationIds: vi.fn(async (_vendor: string, ids: readonly string[]) => new Set(ids)),
  activeIntegrationIdsByVendor: vi.fn(async (ids: { sentinelone?: readonly string[]; huntress?: readonly string[] }) => ({
    sentinelone: new Set(ids.sentinelone ?? []),
    huntress: new Set(ids.huntress ?? []),
  })),
  activeIntegrationIdsOfReadableAgents: vi.fn(async () => ({
    sentinelone: ['connected-integration'],
    huntress: ['connected-integration'],
  })),
  activeAgentIntegrationIdsForOrg: vi.fn(async () => ({
    sentinelone: ['connected-integration'],
    huntress: ['connected-integration'],
  })),
}));
import { PgDialect } from 'drizzle-orm/pg-core';
import { devices } from '../db/schema';

// Drizzle mock pattern copied verbatim from hardwareLifecycleReport.test.ts:
// every `db.select()` call resolves the next queued row set, in call order.
vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
  },
}));

import { db } from '../db';
import type { OrgReportGenerationAuthority } from './siteScope';
import { generateThreatDetectionReport } from './threatDetectionReport';
import { activeAgentIntegrationIdsForOrg } from './securityIntegrationDisconnect';
import type { ThreatDetectionSummary, ThreatIncidentRow } from '@breeze/shared';
import type { EvidenceRunContext, ReportResult } from './reportGenerationService';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PARTNER_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function summaryOf(result: ReportResult): ThreatDetectionSummary {
  return result.summary as ThreatDetectionSummary;
}

/** Records the WHERE fragments each select chain received so a test can prove a
 *  branch pushed its own site filter rather than relying on a sibling's. */
const whereCalls: unknown[][] = [];
/** Records each select's projection and every join it made, so a test can
 *  inspect how a stored device link is resolved. */
const selectCalls: { cols: Record<string, unknown> | undefined; joins: { table: unknown; on: unknown }[] }[] = [];

function queueSelects(...resultSets: unknown[][]) {
  const queue = [...resultSets];
  whereCalls.length = 0;
  selectCalls.length = 0;
  vi.mocked(db.select).mockImplementation(((cols?: Record<string, unknown>) => {
    const rows = queue.shift() ?? [];
    const entry = { cols, joins: [] as { table: unknown; on: unknown }[] };
    selectCalls.push(entry);
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'innerJoin', 'orderBy', 'limit', 'groupBy']) {
      chain[method] = () => chain;
    }
    chain.leftJoin = (table: unknown, on: unknown) => {
      entry.joins.push({ table, on });
      return chain;
    };
    chain.where = (...args: unknown[]) => {
      whereCalls.push(args);
      return chain;
    };
    (chain as { then?: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve);
    return chain;
  }) as never);
}

function authority(
  kind: 'unrestricted' | 'restricted' = 'unrestricted',
  siteIds: string[] = [],
): OrgReportGenerationAuthority {
  return {
    principalKind: 'user',
    scope: kind === 'restricted'
      ? { version: 1, kind, orgId: ORG_ID, siteIds }
      : { version: 1, kind, orgId: ORG_ID },
    principalUserId: USER_ID,
    capturedAt: new Date('2026-09-30T05:18:00.000Z'),
    fingerprint: kind === 'restricted' ? 'a'.repeat(64) : 'f'.repeat(64),
  };
}

const ORG_ROW = [{ id: ORG_ID, name: 'Acme Legal', partnerId: PARTNER_ID }];
const ACTIVE_INTEGRATION = [{
  id: '44444444-4444-4444-8444-444444444444',
  lastSyncAt: new Date('2026-09-30T05:00:00.000Z'),
  lastSyncStatus: 'ok',
  createdAt: new Date('2026-08-01T00:00:00.000Z'),
}];

const PERIOD_SEP: EvidenceRunContext = {
  periodStart: '2026-09-01',
  periodEnd: '2026-09-30',
  generatedAt: '2026-09-30T05:18:00.000Z',
  deliverableId: 'd0000000-0000-4000-8000-0000000000d1',
};

function incidentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'e0000000-0000-4000-8000-000000000001',
    deviceId: 'd0000000-0000-4000-8000-000000000001',
    hostname: 'host-1',
    severity: 'high',
    category: 'malware',
    title: 'Suspicious process',
    status: 'open',
    reportedAt: new Date('2026-09-10T00:00:00.000Z'),
    resolvedAt: null,
    recommendation: 'Isolate the host',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('generateThreatDetectionReport', () => {
  it('renders a whole-report data gap when no active Huntress integration exists', async () => {
    queueSelects(ORG_ROW, /* devices */ [], /* integration */ []);
    const res = await generateThreatDetectionReport(ORG_ID, {}, authority());
    const s = summaryOf(res);
    expect(s.coverage?.sourceStatus).toBe('not_connected');
    // The load-bearing assertion: unmeasured, NOT zero.
    expect(s.incidents?.opened).toBeNull();
    expect(s.incidents?.resolved).toBeNull();
    expect(s.agentCoverage?.huntressAgents).toBeNull();
    // Breeze's own fleet count IS measured and stays a number: the reader
    // learns the size of the unmonitored fleet rather than seeing nothing.
    expect(s.agentCoverage?.breezeDevices).toBe(0);
    expect(res.rows).toEqual([]);
    expect(s.dataGaps?.join(' ')).toMatch(/not connected/i);
    expect(s.dataGaps?.join(' ')).not.toMatch(/\bno incidents\b/i);
  });

  it('reports never_synced rather than zero when the integration has never run', async () => {
    queueSelects(
      ORG_ROW,
      [],
      [{ id: ACTIVE_INTEGRATION[0]!.id, lastSyncAt: null, lastSyncStatus: null }],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority()));
    expect(s.coverage?.sourceStatus).toBe('never_synced');
    expect(s.incidents?.opened).toBeNull();
  });

  it('uses the occurrence period, not now(), when an evidence context is given', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], [], []);
    const s = summaryOf(
      await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP),
    );
    expect(s.coverage?.periodStart).toBe('2026-09-01');
    expect(s.coverage?.periodEnd).toBe('2026-09-30');
    // Generation is on the DUE DAY, so it precedes the period end.
    expect(s.coverage?.generatedAt).toBe('2026-09-30T05:18:00.000Z');
    expect(res0Generated(s)).toBe('2026-09-30T05:18:00.000Z');
  });

  it.each([
    ['last_7_days', '2026-10-14'],
    ['last_90_days', '2026-07-23'],
  ])('honours a %s dateRange preset on an ad-hoc run (#9562)', async (preset, expectedStart) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T12:00:00.000Z'));
    try {
      queueSelects(ORG_ROW, [], [{ ...ACTIVE_INTEGRATION[0]!, createdAt: new Date('2026-01-01T00:00:00.000Z') }], [], [], [], [], [], []);
      const s = summaryOf(await generateThreatDetectionReport(ORG_ID, { dateRange: { preset } }, authority()));
      expect(s.coverage?.periodStart).toBe(expectedStart);
      expect(s.coverage?.periodEnd).toBe('2026-10-21');
    } finally {
      vi.useRealTimers();
    }
  });

  it('states the actual coverage window when the integration synced mid-period', async () => {
    queueSelects(
      ORG_ROW,
      [],
      ACTIVE_INTEGRATION,
      [], // agents
      [], // window metrics
      [], // rows
      [], // carried in
      [{ earliest: new Date('2026-09-14T00:00:00.000Z') }],
    );
    const s = summaryOf(
      await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP),
    );
    expect(s.coverage?.coveredFrom).toBe('2026-09-14T00:00:00.000Z');
    expect(s.dataGaps?.join(' ')).toMatch(/does not cover/i);
  });

  // Postgres drops a NULL-device incident before Node sees it: the site
  // predicate is evaluated against a LEFT JOIN, so `devices.site_id` is NULL
  // and `NULL IN (...)` is UNKNOWN. The window query therefore returns ONLY
  // the attributable row — which is exactly why the excluded count must come
  // from its own query, and why filtering the result set would report 0
  // forever. This test models that SQL behaviour rather than assuming the
  // dropped row arrives in JS.
  // The likeliest org to be told a comfortable lie: a quiet one, connected
  // mid-period, with zero incidents ever. MIN(reported_at) is NULL for it, so
  // deriving the covered window from held rows alone would skip the shortfall
  // check and print "0 detections" over a period that mostly predates
  // collection. The integration's created_at is the floor that prevents it.
  it('falls back to when collection started when the org holds no incidents at all', async () => {
    queueSelects(
      ORG_ROW,
      [],
      [{ ...ACTIVE_INTEGRATION[0]!, createdAt: new Date('2026-09-20T00:00:00.000Z') }],
      [], [], [], [],
      [{ earliest: null }],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP));
    expect(s.incidents?.opened).toBe(0);
    expect(s.coverage?.coveredFrom).toBe('2026-09-20T00:00:00.000Z');
    // The load-bearing part: a zero is printed ONLY alongside the disclosure
    // that most of the period was never observed.
    expect(s.coverage?.note).toMatch(/does not cover/i);
    expect(s.dataGaps?.length).toBeGreaterThan(0);
  });

  it('prefers a held incident older than the integration row over the collection floor', async () => {
    queueSelects(
      ORG_ROW,
      [],
      [{ ...ACTIVE_INTEGRATION[0]!, createdAt: new Date('2026-09-20T00:00:00.000Z') }],
      [], [], [], [],
      // The first sync reaches back a day, so a held row CAN predate created_at.
      [{ earliest: new Date('2026-09-19T00:00:00.000Z') }],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP));
    expect(s.coverage?.coveredFrom).toBe('2026-09-19T00:00:00.000Z');
  });

  it('names a missing org row as our fault rather than blaming the setup', async () => {
    queueSelects([], [], []);
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority()));
    expect(s.dataGaps?.join(' ')).toMatch(/could not be read/i);
    expect(s.dataGaps?.join(' ')).toMatch(/fault on our side/i);
    // The sentence that would blame the customer's Huntress setup for a tenant
    // that no longer exists.
    expect(s.dataGaps?.join(' ')).not.toMatch(/not connected for this partner/i);
    expect(s.incidents?.opened).toBeNull();
    // No device pair for a tenant that could not be read, and no SentinelOne
    // or EDR query was run for it: org, devices only.
    expect(Object.keys(s.agentCoverage ?? {})).not.toContain('detectionAgentSources');
    expect(s.agentCoverage?.devicesWithDetectionAgent).toBeUndefined();
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
  });

  it('records whether the carried-in section was switched off, so N/A is not ambiguous', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], []);
    const off = summaryOf(
      await generateThreatDetectionReport(ORG_ID, { includeCarriedIn: false }, authority(), PERIOD_SEP),
    );
    expect(off.coverage?.carriedInIncluded).toBe(false);
    expect(off.incidents?.carriedIn).toBeNull();

    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], []);
    const on = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP));
    expect(on.coverage?.carriedInIncluded).toBe(true);
  });

  it('discloses the unattributable count from its own query under a restricted authority', async () => {
    queueSelects(
      ORG_ROW,
      [],
      ACTIVE_INTEGRATION,
      [],
      // window metrics — the DB already excluded i1 (device_id IS NULL)
      [incidentRow({ id: 'i2', deviceId: 'd0000000-0000-4000-8000-000000000001' })],
      // the independent unattributable count
      [{ total: 1 }],
      [incidentRow({ id: 'i2' })],
      [],
      [],
    );
    const res = await generateThreatDetectionReport(ORG_ID, {}, authority('restricted', [SITE_A]));
    expect((res.rows as ThreatIncidentRow[]).map((r) => r.id)).toEqual(['i2']);
    expect(summaryOf(res).coverage?.unattributableExcluded).toBe(1);
    expect(summaryOf(res).incidents?.opened).toBe(1);
    // The whole point of the count: the reader is TOLD something was dropped.
    expect(summaryOf(res).dataGaps?.join(' ')).toMatch(/could not be attributed/i);
  });

  it('discloses unattributable incidents for an unrestricted run narrowed by cfg.sites', async () => {
    queueSelects(
      ORG_ROW,
      [],
      ACTIVE_INTEGRATION,
      [],
      [incidentRow({ id: 'i2' })],
      [{ total: 2 }],
      [incidentRow({ id: 'i2' })],
      [],
      [],
    );
    const res = await generateThreatDetectionReport(ORG_ID, { sites: [SITE_A] }, authority());
    expect(summaryOf(res).coverage?.unattributableExcluded).toBe(2);
    expect(summaryOf(res).dataGaps?.join(' ')).toMatch(/could not be attributed/i);
  });

  // No site predicate at all, so nothing is dropped and no count query runs:
  // an unattributable incident is genuinely INCLUDED, not silently excluded.
  it('includes unattributable incidents under an unrestricted, unnarrowed authority', async () => {
    queueSelects(
      ORG_ROW,
      [],
      ACTIVE_INTEGRATION,
      [],
      [incidentRow({ id: 'i1', deviceId: null }), incidentRow({ id: 'i2' })],
      [incidentRow({ id: 'i1', deviceId: null, hostname: null }), incidentRow({ id: 'i2' })],
      [],
      [],
    );
    const res = await generateThreatDetectionReport(ORG_ID, {}, authority());
    expect((res.rows as ThreatIncidentRow[]).map((r) => r.id)).toEqual(['i1', 'i2']);
    expect(summaryOf(res).coverage?.unattributableExcluded).toBe(0);
    expect(summaryOf(res).incidents?.opened).toBe(2);
  });

  it('pushes a site predicate in every query branch under a restricted authority', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], [], []);
    await generateThreatDetectionReport(ORG_ID, {}, authority('restricted', [SITE_A]), PERIOD_SEP);
    // org, devices, integration, agents, window metrics, unattributable count,
    // rows, carried-in, earliest, the two EDR coverage queries (#8164), then
    // the SentinelOne and EDR device-coverage queries (#12046)
    expect(whereCalls).toHaveLength(13);
    // Every branch except the org lookup, the integration lookup and the
    // unattributable COUNT filters by site itself — including the device count
    // that runs before the source check. The count query is deliberately not
    // site-scoped: it exists to count the rows the site predicate drops, so
    // applying that predicate to it would make it report 0 forever.
    const siteScopedBranches = whereCalls.filter((_, i) => i !== 0 && i !== 2 && i !== 5);
    // 6 Huntress-path branches + the two EDR coverage branches (#8164) + the
    // SentinelOne and EDR device-coverage branches (#12046), which push their
    // own site predicate too.
    expect(siteScopedBranches).toHaveLength(10);
    siteScopedBranches.forEach((call, index) => {
      expect(containsValue(call, SITE_A), `site-scoped branch ${index + 1} lost its filter`).toBe(true);
    });
    expect(containsValue(whereCalls[5], SITE_A), 'the unattributable count must NOT be site-scoped').toBe(false);
  });

  it('returns an empty-but-shaped result for a restricted authority with zero sites', async () => {
    queueSelects();
    const res = await generateThreatDetectionReport(ORG_ID, {}, authority('restricted', []));
    expect(res.rows).toEqual([]);
    expect(res.rowCount).toBe(0);
    expect(res.summary).toBeTruthy();
    expect(summaryOf(res).incidents?.opened).toBeNull();
  });

  it('never renders the raw details jsonb', async () => {
    const withDetails = incidentRow({ recommendation: 'Isolate the host' });
    queueSelects(
      ORG_ROW,
      [],
      ACTIVE_INTEGRATION,
      [],
      [withDetails],
      [{ ...withDetails, details: { secret: 'do-not-render' } }],
      [],
      [],
    );
    const res = await generateThreatDetectionReport(ORG_ID, {}, authority());
    expect(JSON.stringify(res)).not.toMatch(/do-not-render/);
    expect((res.rows as ThreatIncidentRow[])[0]?.recommendation).toBe('Isolate the host');
  });

  it('caps the incident table at topIncidents and discloses the number withheld', async () => {
    const metrics = Array.from({ length: 150 }, (_, i) => incidentRow({ id: `i${i}` }));
    const rows = metrics.slice(0, 100);
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], metrics, rows, [], []);
    const res = await generateThreatDetectionReport(ORG_ID, { topIncidents: 100 }, authority());
    expect(res.rows).toHaveLength(100);
    expect(summaryOf(res).coverage?.withheld).toBe(50);
  });

  it('counts severity and resolution from the window set, not the capped table', async () => {
    queueSelects(
      ORG_ROW,
      [],
      ACTIVE_INTEGRATION,
      [],
      [
        incidentRow({ id: 'i1', severity: 'critical', status: 'resolved', resolvedAt: new Date('2026-09-10T02:00:00.000Z') }),
        incidentRow({ id: 'i2', severity: 'low', status: 'open' }),
      ],
      [incidentRow({ id: 'i1' })],
      [],
      [],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, { topIncidents: 1 }, authority()));
    expect(s.incidents?.opened).toBe(2);
    expect(s.incidents?.resolved).toBe(1);
    expect(s.incidents?.bySeverity).toEqual({ critical: 1, low: 1 });
    expect(s.incidents?.meanResolveHours).toBe(2);
  });

  it('reports mean resolution as null, not zero, when nothing was resolved in the period', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [incidentRow()], [incidentRow()], [], []);
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority()));
    expect(s.incidents?.resolved).toBe(0);
    expect(s.incidents?.meanResolveHours).toBeNull();
  });

  it('skips the carried-in query when the config turns it off', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], []);
    const s = summaryOf(
      await generateThreatDetectionReport(ORG_ID, { includeCarriedIn: false }, authority(), PERIOD_SEP),
    );
    expect(s.incidents?.carriedIn).toBeNull();
    // 7 pre-existing queries + the two EDR coverage queries (#8164) + the
    // SentinelOne and EDR device-coverage queries (#12046)
    expect(whereCalls).toHaveLength(11);
  });

  // STALE_SYNC_MS is 48h, deliberately not 24h, so one missed nightly run does
  // not cry wolf. These two pin both sides of that threshold, and — the part
  // that matters — prove a stale source still reports REAL counts rather than
  // being nulled out like not_connected/never_synced.
  it('stays ok when the last sync is inside the 48h staleness window', async () => {
    queueSelects(
      ORG_ROW,
      [],
      [{ ...ACTIVE_INTEGRATION[0]!, lastSyncAt: new Date('2026-09-28T06:00:00.000Z') }],
      [], [incidentRow()], [incidentRow()], [], [],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP));
    expect(s.coverage?.sourceStatus).toBe('ok');
  });

  it('marks the source stale past 48h but still reports measured counts', async () => {
    queueSelects(
      ORG_ROW,
      [],
      [{ ...ACTIVE_INTEGRATION[0]!, lastSyncAt: new Date('2026-09-27T00:00:00.000Z') }],
      [], [incidentRow()], [incidentRow()], [], [],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP));
    expect(s.coverage?.sourceStatus).toBe('stale');
    // NOT nulled: the data held is real, it just stops at the last sync.
    expect(s.incidents?.opened).toBe(1);
    expect(s.coverage?.lastSyncAt).toBe('2026-09-27T00:00:00.000Z');
    expect(s.dataGaps?.join(' ')).toMatch(/last synced/i);
    expect(s.dataGaps?.join(' ')).not.toMatch(/\bno incidents\b/i);
  });

  it('counts Huntress agent coverage against Breeze devices', async () => {
    queueSelects(
      ORG_ROW,
      [
        { id: 'd0000000-0000-4000-8000-000000000001' },
        { id: 'd0000000-0000-4000-8000-000000000002' },
        { id: 'd0000000-0000-4000-8000-000000000003' },
      ],
      ACTIVE_INTEGRATION,
      [
        { deviceId: 'd0000000-0000-4000-8000-000000000001', status: 'online' },
        { deviceId: 'd0000000-0000-4000-8000-000000000002', status: 'offline' },
      ],
      [], [], [], [],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority()));
    expect(s.agentCoverage).toEqual({
      huntressAgents: 2,
      breezeDevices: 3,
      agentsOffline: 1,
      devicesWithoutAgent: 1,
      devicesWithDetectionAgent: 2,
      devicesWithoutDetectionAgent: 1,
      detectionAgentSources: ['huntress'],
      unmatchedAgents: 0,
    });
  });

  // #12046: the tiles printed "8 with an agent / 12 managed / 8 without",
  // because the first counted Huntress agents (matched or not) and only
  // Huntress counted as a detection agent at all.
  it('reconciles device coverage across Huntress, SentinelOne and EDR, and counts unmatched agents', async () => {
    const D = (n: number) => `d0000000-0000-4000-8000-00000000000${n}`;
    queueSelects(
      ORG_ROW,
      [{ id: D(1) }, { id: D(2) }, { id: D(3) }, { id: D(4) }, { id: D(5) }],
      ACTIVE_INTEGRATION,
      [
        { deviceId: D(1), status: 'online' },
        { deviceId: null, status: 'online' }, // never matched to a Breeze device
        { deviceId: D(9), status: 'offline' }, // matched to a device outside the managed fleet
      ],
      [], [], [], [{ earliest: null }],
      /* edr endpoint count */ [{ total: 2 }],
      /* edr open detections */ [],
      /* s1 agent devices */ [{ deviceId: D(2) }],
      /* edr endpoint devices */ [{ deviceId: D(1) }, { deviceId: D(3) }],
    );
    const s = summaryOf(await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP));
    expect(s.agentCoverage).toMatchObject({
      huntressAgents: 3,
      breezeDevices: 5,
      agentsOffline: 1,
      // Huntress-only, kept for legacy readers.
      devicesWithoutAgent: 4,
      // d1 (Huntress + EDR), d2 (SentinelOne), d3 (EDR); d4 and d5 have none.
      devicesWithDetectionAgent: 3,
      devicesWithoutDetectionAgent: 2,
      detectionAgentSources: ['huntress', 'sentinelone', 'edr'],
      unmatchedAgents: 2,
    });
    const a = s.agentCoverage!;
    expect(a.devicesWithDetectionAgent! + a.devicesWithoutDetectionAgent!).toBe(a.breezeDevices);
  });

  it('asks the connected-integration lookup about SentinelOne agents only (#12726)', async () => {
    vi.mocked(activeAgentIntegrationIdsForOrg).mockClear();
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], [], [], []);
    await generateThreatDetectionReport(ORG_ID, {}, authority(), PERIOD_SEP);
    // Huntress coverage is pinned to the connected integration row in SQL.
    expect(vi.mocked(activeAgentIntegrationIdsForOrg).mock.calls).toEqual([[ORG_ID, ['sentinelone']]]);
  });

  it('pushes the managed-fleet and site predicates into the SentinelOne and EDR coverage queries', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], [], [], []);
    await generateThreatDetectionReport(ORG_ID, {}, authority('restricted', [SITE_A]), PERIOD_SEP);
    const dialect = new PgDialect();
    // ... 8 earliest, 9/10 EDR coverage (#8164), 11 SentinelOne devices, 12 EDR devices (#12046)
    for (const idx of [11, 12]) {
      const q = dialect.sqlToQuery(whereCalls[idx]![0] as never);
      expect(q.params).toContain(SITE_A);
      expect(q.params).toContain(ORG_ID);
      expect(q.params).toContain('decommissioned');
    }
    expect(dialect.sqlToQuery(whereCalls[11]![0] as never).sql).toMatch(/"s1_agents"\."org_id" = /);
    expect(dialect.sqlToQuery(whereCalls[12]![0] as never).sql).toMatch(/"edr_endpoints"\."org_id" = /);
  });

  // A Huntress incident keeps the device id it was reported against. Once that
  // device moves to another organization, the join must not pick up the other
  // organization's device (hostname) for this organization's report.
  it('joins an incident to its device only while the device is in the incident org', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], [], []);
    await generateThreatDetectionReport(ORG_ID, {}, authority('restricted', [SITE_A]), PERIOD_SEP);
    const dialect = new PgDialect();
    const incidentJoins = selectCalls.flatMap((c) => c.joins)
      .filter((j) => j.table === devices)
      .map((j) => dialect.sqlToQuery(j.on as never).sql)
      .filter((on) => on.includes('"huntress_incidents"."device_id"'));
    // window metrics, unattributable count, rows, carried-in, earliest
    expect(incidentJoins).toHaveLength(5);
    for (const on of incidentJoins) {
      expect(on).toContain('"devices"."org_id" = "huntress_incidents"."org_id"');
    }
    // The table rows and carried-in rows carry the joined device, not the stored link.
    const rowSelects = selectCalls.filter((c) => c.cols && 'hostname' in c.cols && 'recommendation' in c.cols);
    expect(rowSelects).toHaveLength(2);
    for (const c of rowSelects) expect(c.cols!.deviceId).toBe(devices.id);
    // A link to a device no longer in the org is disclosed as unattributable.
    const unattributable = dialect.sqlToQuery(whereCalls[5]![0] as never).sql;
    expect(unattributable).toContain('"devices"."id" is null');
  });

  it('excludes decommissioned devices from the fleet and from agent coverage (#11562)', async () => {
    queueSelects(ORG_ROW, [], ACTIVE_INTEGRATION, [], [], [], [], []);
    await generateThreatDetectionReport(ORG_ID, {}, authority());
    // whereCalls: 0 org, 1 devices (fleet), 2 integration, 3 huntress agents
    const dialect = new PgDialect();
    for (const idx of [1, 3]) {
      const q = dialect.sqlToQuery(whereCalls[idx]![0] as never);
      expect(q.sql).toMatch(/"status" <> \$\d+/);
      expect(q.params).toContain('decommissioned');
    }
  });
});

function res0Generated(s: ThreatDetectionSummary): string | undefined {
  return s.generatedAt;
}

/** Drizzle SQL fragments are cyclic (a column points back at its table), so the
 *  bound site id has to be found by a guarded walk rather than JSON.stringify. */
function containsValue(node: unknown, needle: string, seen = new Set<unknown>()): boolean {
  if (node === needle) return true;
  if (node === null || typeof node !== 'object') return false;
  if (seen.has(node)) return false;
  seen.add(node);
  for (const value of Object.values(node as Record<string, unknown>)) {
    if (containsValue(value, needle, seen)) return true;
  }
  return false;
}
