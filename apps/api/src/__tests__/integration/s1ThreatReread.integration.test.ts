/**
 * #14971: the threat sync on real Postgres, through the real SentinelOne
 * client. Only the HTTP call and the event bus are replaced; the records have
 * the v2.1 form with invented values.
 *
 * Threats that earlier syncs skipped lie before `last_sync_at`, so the first
 * run for each integration reads all threats again, once. The marker is a key
 * in the metadata of the integration's site rows.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/s1ThreatReread.integration.test.ts
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
import { s1Agents, s1Integrations, s1OrgMappings, s1Threats } from '../../db/schema';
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

async function seed(opts: { agents?: boolean } = {}) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [integration] = await getTestDb().insert(s1Integrations).values({
    partnerId: partner.id,
    name: 'S1',
    apiTokenEncrypted: encryptSecret('s1-token', { aad: 's1_integrations.api_token_encrypted' }),
    managementUrl: 'https://example.sentinelone.net',
    lastSyncAt: new Date(Date.now() - 5 * 60_000),
  }).returning();
  await getTestDb().insert(s1OrgMappings).values([
    { integrationId: integration!.id, partnerId: partner.id, s1SiteId: 'site-1', orgId: org.id, metadata: { kept: 'yes' } },
    { integrationId: integration!.id, partnerId: partner.id, s1SiteId: 'site-2' },
  ]);
  if (opts.agents !== false) {
    await getTestDb().insert(s1Agents).values({ orgId: org.id, integrationId: integration!.id, s1AgentId: 'agent-1' });
  }
  return { orgId: org.id, integrationId: integration!.id };
}

const syncThreats = (integrationId: string) =>
  processSyncIntegration({ type: 'sync-integration', integrationId, syncAgents: false, syncThreats: true });
const threatsOf = (integrationId: string) =>
  getTestDb().select().from(s1Threats).where(eq(s1Threats.integrationId, integrationId));
const metadataOf = async (integrationId: string) =>
  (await getTestDb().select().from(s1OrgMappings).where(eq(s1OrgMappings.integrationId, integrationId))
    .orderBy(s1OrgMappings.s1SiteId)).map((row) => row.metadata as Record<string, unknown> | null);

beforeEach(() => {
  vi.clearAllMocks();
  vendorAnswers([]);
});

describe('SentinelOne threats skipped by earlier syncs', () => {
  it('are read again once for each integration, stored for their organization, and start no event', async () => {
    const a = await seed();
    const b = await seed();
    vendorAnswers([record('old-1'), record('old-2', { mitigationStatus: 'mitigated' })]);

    await syncThreats(a.integrationId);
    await syncThreats(a.integrationId);
    await syncThreats(b.integrationId);

    expect(askedSince()).toEqual([null, expect.any(String), null]);
    for (const { orgId, integrationId } of [a, b]) {
      const rows = (await threatsOf(integrationId)).sort((x, y) => x.s1ThreatId.localeCompare(y.s1ThreatId));
      expect(rows.map((r) => [r.orgId, r.s1ThreatId, r.threatName, r.severity, r.status])).toEqual([
        [orgId, 'old-1', 'old-1.exe', 'high', 'active'],
        [orgId, 'old-2', 'old-2.exe', 'high', 'resolved'],
      ]);
    }
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(await metadataOf(a.integrationId)).toEqual([
      { kept: 'yes', threatsRereadAt: expect.any(String) },
      { threatsRereadAt: expect.any(String) },
    ]);
  });

  it('are asked for again when the first attempt failed', async () => {
    const { integrationId } = await seed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    safeFetchMock.mockResolvedValueOnce({ ok: false, status: 503, text: async () => '' });

    await expect(syncThreats(integrationId)).rejects.toThrow('503');
    expect(await metadataOf(integrationId)).toEqual([{ kept: 'yes' }, null]);
    await syncThreats(integrationId);
    await syncThreats(integrationId);

    expect(askedSince()).toEqual([null, null, expect.any(String)]);
  });

  it('wait until the integration has agents to attach them to', async () => {
    const { integrationId, orgId } = await seed({ agents: false });
    await syncThreats(integrationId);
    await getTestDb().insert(s1Agents).values({ orgId, integrationId, s1AgentId: 'agent-1' });
    await syncThreats(integrationId);
    await syncThreats(integrationId);

    expect(askedSince()).toEqual([expect.any(String), null, expect.any(String)]);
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
