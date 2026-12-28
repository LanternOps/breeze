/**
 * #14971: the threat sync on real Postgres, through the real SentinelOne
 * client. Only the HTTP call and the event bus are replaced; the records have
 * the v2.1 form with invented values.
 *
 * Threats have their own start time (`last_threat_sync_started_at`): the moment
 * the last complete and stored threat read started. Empty = read all threats,
 * which each integration does once after the upgrade.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/s1ThreatSync.integration.test.ts
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const { safeFetchMock, publishEventMock } = vi.hoisted(() => ({
  safeFetchMock: vi.fn(),
  publishEventMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../services/urlSafety', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/urlSafety')>()),
  safeFetch: safeFetchMock,
}));
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: publishEventMock,
}));

import { processSyncIntegration } from '../../jobs/s1Sync';
import { s1Agents, s1Integrations, s1Threats } from '../../db/schema';
import { encryptSecret } from '../../services/secretCrypto';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const OLD = '2026-03-02T08:00:00.000Z';
const LATER = '2026-03-09T08:00:00.000Z';

function record(id: string, threatInfo: Record<string, unknown> = {}) {
  return {
    id,
    agentRealtimeInfo: { agentId: 'agent-1' },
    mitigationStatus: [{ action: 'quarantine', status: 'success' }],
    threatInfo: {
      threatName: `${id}.exe`,
      classification: 'Malware',
      confidenceLevel: 'malicious',
      originatorProcess: 'explorer.exe',
      mitigationStatus: 'not_mitigated',
      incidentStatus: 'unresolved',
      createdAt: OLD,
      identifiedAt: OLD,
      updatedAt: OLD,
      ...threatInfo,
    },
  };
}

function vendorAnswers(records: unknown[]) {
  safeFetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: records, pagination: {} }) });
}

/** `updatedAt__gte` of each threat request so far; null = all threats. */
const askedSince = () =>
  safeFetchMock.mock.calls.map((call) => new URL(call[0] as string).searchParams.get('updatedAt__gte'));

async function seed(opts: { agents?: boolean; startedAt?: Date | null } = {}) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [integration] = await getTestDb().insert(s1Integrations).values({
    partnerId: partner.id,
    name: 'S1',
    apiTokenEncrypted: encryptSecret('s1-token', { aad: 's1_integrations.api_token_encrypted' }),
    managementUrl: 'https://example.sentinelone.net',
    lastSyncAt: new Date(Date.now() - 5 * 60_000),
    lastThreatSyncStartedAt: opts.startedAt ?? null,
  }).returning();
  if (opts.agents !== false) await addAgent(org.id, integration!.id);
  return { orgId: org.id, integrationId: integration!.id };
}

const addAgent = (orgId: string, integrationId: string) =>
  getTestDb().insert(s1Agents).values({ orgId, integrationId, s1AgentId: 'agent-1' });
const run = (integrationId: string, syncAgents: boolean, syncThreats: boolean) =>
  processSyncIntegration({ type: 'sync-integration', integrationId, syncAgents, syncThreats });
const syncThreats = (integrationId: string) => run(integrationId, false, true);
const threatsOf = (integrationId: string) =>
  getTestDb().select().from(s1Threats).where(eq(s1Threats.integrationId, integrationId));
const integrationRow = async (integrationId: string) =>
  (await getTestDb().select().from(s1Integrations).where(eq(s1Integrations.id, integrationId)))[0]!;
const announced = () => publishEventMock.mock.calls.map((call) => call[2].s1ThreatId);
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const newRecord = (id: string, at = minutesAgo(1).toISOString()) =>
  record(id, { createdAt: at, identifiedAt: at, updatedAt: at });

beforeEach(() => {
  vi.clearAllMocks();
  safeFetchMock.mockReset();
  vendorAnswers([]);
});
afterEach(() => {
  delete process.env.S1_SYNC_MAX_PAGES;
  vi.restoreAllMocks();
});

describe('the first threat sync after the upgrade', () => {
  it('reads all threats once for each integration, stores them for their organization, announces only new ones', async () => {
    const a = await seed();
    const b = await seed();
    vendorAnswers([record('old-1'), record('old-2', { mitigationStatus: 'mitigated' }), newRecord('new')]);

    await syncThreats(a.integrationId);
    await syncThreats(a.integrationId);
    expect(askedSince()).toEqual([null, expect.any(String)]);
    expect(announced()).toEqual(['new']);

    await syncThreats(b.integrationId);
    expect(askedSince()[2]).toBeNull();
    expect(announced()).toEqual(['new', 'new']); // the same id in another integration is another threat
    for (const { orgId, integrationId } of [a, b]) {
      const rows = (await threatsOf(integrationId)).sort((x, y) => x.s1ThreatId.localeCompare(y.s1ThreatId));
      expect(rows.map((r) => [r.orgId, r.s1ThreatId, r.threatName, r.severity, r.status])).toEqual([
        [orgId, 'new', 'new.exe', 'high', 'active'],
        [orgId, 'old-1', 'old-1.exe', 'high', 'active'],
        [orgId, 'old-2', 'old-2.exe', 'high', 'resolved'],
      ]);
    }
  });

  it('reads all again as long as there is no agent to attach a threat to', async () => {
    const { integrationId, orgId } = await seed({ agents: false });
    vendorAnswers([record('old-1')]);
    await syncThreats(integrationId);
    expect((await integrationRow(integrationId)).lastThreatSyncStartedAt).toBeNull();

    await addAgent(orgId, integrationId);
    await syncThreats(integrationId);
    expect(askedSince()).toEqual([null, null]);
    expect(await threatsOf(integrationId)).toHaveLength(1);
    expect((await integrationRow(integrationId)).lastThreatSyncStartedAt).not.toBeNull();
  });
});

describe('the start time of the threat sync', () => {
  it('is not moved by an agent-only run, so a threat that changed before it is still read and announced', async () => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });

    await run(integrationId, true, false);
    const afterAgents = await integrationRow(integrationId);
    expect(afterAgents.lastThreatSyncStartedAt).toEqual(start);
    expect(afterAgents.lastSyncAt!.getTime()).toBeGreaterThan(minutesAgo(1).getTime());

    safeFetchMock.mockClear();
    vendorAnswers([newRecord('between', minutesAgo(3).toISOString())]);
    await syncThreats(integrationId);
    expect(askedSince()).toEqual([start.toISOString()]);
    expect(announced()).toEqual(['between']);
  });

  it('is the moment the request started, not the moment it ended', async () => {
    const { integrationId } = await seed();
    let answeredAt = 0;
    safeFetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      answeredAt = Date.now();
      return { ok: true, json: async () => ({ data: [], pagination: {} }) };
    });
    await syncThreats(integrationId);
    const { lastThreatSyncStartedAt } = await integrationRow(integrationId);
    expect(lastThreatSyncStartedAt!.getTime()).toBeLessThan(answeredAt - 30);
  });

  it('does not move when the run fails', async () => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    safeFetchMock.mockResolvedValueOnce({ ok: false, status: 503, text: async () => '' });

    await expect(syncThreats(integrationId)).rejects.toThrow('503');
    expect((await integrationRow(integrationId)).lastThreatSyncStartedAt).toEqual(start);
  });

  it('does not move when the threats were read but could not be stored', async () => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vendorAnswers([newRecord('ok'), record('refused', { classification: 'x'.repeat(61) })]);

    await expect(syncThreats(integrationId)).rejects.toThrow();
    expect((await integrationRow(integrationId)).lastThreatSyncStartedAt).toEqual(start);
    expect(await threatsOf(integrationId)).toEqual([]);
    expect(announced()).toEqual([]);
  });

  it('does not move when the page limit cuts the run off, and the repeat announces nothing twice', async () => {
    process.env.S1_SYNC_MAX_PAGES = '1';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [newRecord('t')], pagination: { nextCursor: 'more' } }),
    });

    await syncThreats(integrationId);
    await syncThreats(integrationId);

    expect(await integrationRow(integrationId)).toMatchObject({ lastThreatSyncStartedAt: start, lastSyncStatus: 'partial' });
    expect(await threatsOf(integrationId)).toHaveLength(1);
    expect(announced()).toEqual(['t']);
  });
});

describe('a threat that was stored but not active', () => {
  it('is announced when it becomes active', async () => {
    const { integrationId } = await seed({ startedAt: minutesAgo(5) });
    // Reported while the first run reads, so it is inside the window of the second too.
    const createdAt = new Date(Date.now() + 1000).toISOString();
    vendorAnswers([record('t', { createdAt, incidentStatus: 'in_progress' })]);
    await syncThreats(integrationId);
    expect(announced()).toEqual([]);

    vendorAnswers([record('t', { createdAt })]);
    await syncThreats(integrationId);
    expect(announced()).toEqual(['t']);
  });
});

describe('two threat runs at the same time', () => {
  it('store and announce a threat once: the later one waits and sees what the first stored', async () => {
    const { orgId, integrationId } = await seed({ startedAt: minutesAgo(5) });
    vendorAnswers([newRecord('t')]);

    // The first run, held open before its commit: integration row locked, threat stored.
    let second!: Promise<unknown>;
    await getTestDb().transaction(async (tx) => {
      await tx.select({ id: s1Integrations.id }).from(s1Integrations)
        .where(eq(s1Integrations.id, integrationId)).for('no key update');
      second = syncThreats(integrationId);
      await vi.waitFor(() => expect(safeFetchMock).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.insert(s1Threats).values({
        orgId, integrationId, s1ThreatId: 't', status: 'active', detectedAt: minutesAgo(1),
      });
    });
    await second;

    expect(await threatsOf(integrationId)).toHaveLength(1);
    expect(announced()).toEqual([]);
  });
});

describe('the date a threat was resolved', () => {
  it('stays when a resolved threat changes again, and goes when it is reopened', async () => {
    const { integrationId } = await seed();
    const resolvedAt = async () => (await threatsOf(integrationId))[0]!.resolvedAt;

    vendorAnswers([record('t', { incidentStatus: 'resolved', updatedAt: OLD })]);
    await syncThreats(integrationId);
    expect(await resolvedAt()).toEqual(new Date(OLD));

    vendorAnswers([record('t', { incidentStatus: 'resolved', updatedAt: LATER })]);
    await syncThreats(integrationId);
    expect(await resolvedAt()).toEqual(new Date(OLD));

    vendorAnswers([record('t', { updatedAt: LATER })]);
    await syncThreats(integrationId);
    expect(await resolvedAt()).toBeNull();
  });
});
