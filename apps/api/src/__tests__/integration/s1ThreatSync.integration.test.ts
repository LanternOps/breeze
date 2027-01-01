/**
 * #14971: the threat sync on real Postgres, through the real SentinelOne
 * client and the real event store. Only the HTTP call is replaced; the records
 * have the v2.1 form with invented values.
 *
 * `threats_read_until` = how far the threats have been read (empty = from the
 * beginning, which each integration does once after the upgrade), for the console in
 * `threats_read_console`. `threats_news_since` = start of the last complete read.
 * A detection is stored in the transaction that stores its threat (`stageEvents`).
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/s1ThreatSync.integration.test.ts
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const { safeFetchMock, die } = vi.hoisted(() => ({
  safeFetchMock: vi.fn(),
  /** Where the next runs stop, as a process that ends there would. */
  die: { beforeCommit: false, afterCommit: false },
}));
vi.mock('../../services/urlSafety', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/urlSafety')>()),
  safeFetch: safeFetchMock,
}));
// Nothing that waits for the commit runs any more.
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return {
    ...actual,
    runAfterDbContextCommit: (...args: Parameters<typeof actual.runAfterDbContextCommit>) =>
      die.afterCommit ? undefined : actual.runAfterDbContextCommit(...args),
  };
});
// The last statement of the transaction that stores the threats.
vi.mock('../../services/eventOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/eventOutbox')>();
  return {
    ...actual,
    stageEvents: async (...args: Parameters<typeof actual.stageEvents>) => {
      await actual.stageEvents(...args);
      if (die.beforeCommit) throw new Error('the run died before the commit');
    },
  };
});

import { processSyncIntegration } from '../../jobs/s1Sync';
import { eventDeliveryReceipts, s1Agents, s1Integrations, s1OrgMappings, s1Threats } from '../../db/schema';
import type { BreezeEvent } from '../../services/eventBus';
import { runOwedDeliveries } from '../../services/eventOutbox';
import { _resetEventSubscriberRegistryForTests, registerEventSubscriber } from '../../services/eventSubscriberRegistry';
import { encryptSecret } from '../../services/secretCrypto';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const OLD = '2026-03-02T08:00:00.000Z';
const LATER = '2026-03-09T08:00:00.000Z';
const CONSOLE = 'https://example.sentinelone.net';

function record(id: string, threatInfo: Record<string, unknown> = {}) {
  return {
    id,
    agentRealtimeInfo: { agentId: 'agent-1', siteId: 'site-1' },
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

async function seed(opts: { agents?: boolean; mapped?: boolean; startedAt?: Date | null } = {}) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [integration] = await getTestDb().insert(s1Integrations).values({
    partnerId: partner.id,
    name: 'S1',
    apiTokenEncrypted: encryptSecret('s1-token', { aad: 's1_integrations.api_token_encrypted' }),
    managementUrl: CONSOLE,
    lastSyncAt: new Date(Date.now() - 5 * 60_000),
    threatsReadUntil: opts.startedAt ?? null,
    threatsNewsSince: opts.startedAt ?? null,
    threatsReadConsole: CONSOLE,
  }).returning();
  await getTestDb().insert(s1OrgMappings).values({
    integrationId: integration!.id,
    partnerId: partner.id,
    s1SiteId: 'site-1',
    orgId: opts.mapped === false ? null : org.id,
    metadata: opts.mapped === false ? {} : { threatsCoveredForOrg: org.id },
  });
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
/** What a subscriber of the event bus got, once every stored event was published. */
const received = vi.fn<(event: BreezeEvent) => Promise<void>>();
async function announced() {
  await vi.waitFor(async () => {
    const open = await getTestDb().select({ status: eventDeliveryReceipts.status }).from(eventDeliveryReceipts);
    expect(open.filter((row) => row.status !== 'delivered')).toEqual([]);
  }, { timeout: 5_000 });
  return received.mock.calls.map(([event]) => event.payload.s1ThreatId);
}
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const newRecord = (id: string, at = minutesAgo(1).toISOString()) =>
  record(id, { createdAt: at, identifiedAt: at, updatedAt: at });

/** Holds the vendor's answer back until `during` has run. */
async function whileReading(integrationId: string, records: unknown[], during: () => Promise<unknown>) {
  let answer!: () => void;
  const gate = new Promise<void>((resolve) => { answer = resolve; });
  safeFetchMock.mockImplementationOnce(async () => {
    await gate;
    return { ok: true, json: async () => ({ data: records, pagination: {} }) };
  });
  const calls = safeFetchMock.mock.calls.length;
  const slow = syncThreats(integrationId);
  await vi.waitFor(() => expect(safeFetchMock.mock.calls.length).toBeGreaterThan(calls));
  await during();
  answer();
  await slow;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await getTestDb().delete(eventDeliveryReceipts);
  received.mockResolvedValue(undefined);
  _resetEventSubscriberRegistryForTests();
  registerEventSubscriber({ id: 'webhook-delivery', eventTypes: ['s1.threat_detected'], handler: (event) => received(event) });
  safeFetchMock.mockReset();
  vendorAnswers([]);
});
afterEach(() => {
  die.beforeCommit = false;
  die.afterCommit = false;
  _resetEventSubscriberRegistryForTests();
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
    expect(await announced()).toEqual(['new']);

    await syncThreats(b.integrationId);
    expect(askedSince()[2]).toBeNull();
    expect(await announced()).toEqual(['new', 'new']); // the same id in another integration is another threat
    for (const { orgId, integrationId } of [a, b]) {
      const rows = (await threatsOf(integrationId)).sort((x, y) => x.s1ThreatId.localeCompare(y.s1ThreatId));
      expect(rows.map((r) => [r.orgId, r.s1ThreatId, r.threatName, r.severity, r.status])).toEqual([
        [orgId, 'new', 'new.exe', 'high', 'active'],
        [orgId, 'old-1', 'old-1.exe', 'high', 'active'],
        [orgId, 'old-2', 'old-2.exe', 'high', 'resolved'],
      ]);
    }
  });
});

describe('the start time of the threat sync', () => {
  it('is not moved by an agent-only run, so a threat that changed before it is still read and announced', async () => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });

    await run(integrationId, true, false);
    const afterAgents = await integrationRow(integrationId);
    expect(afterAgents.threatsReadUntil).toEqual(start);
    expect(afterAgents.lastSyncAt!.getTime()).toBeGreaterThan(minutesAgo(1).getTime());

    safeFetchMock.mockClear();
    vendorAnswers([newRecord('between', minutesAgo(3).toISOString())]);
    await syncThreats(integrationId);
    expect(askedSince()).toEqual([start.toISOString()]);
    expect(await announced()).toEqual(['between']);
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
    const { threatsReadUntil } = await integrationRow(integrationId);
    // Some minutes before it: the vendor's clock may differ.
    expect(threatsReadUntil!.getTime()).toBeLessThan(answeredAt - 30 - 4 * 60_000);
    expect(threatsReadUntil!.getTime()).toBeGreaterThan(answeredAt - 6 * 60_000);
  });

  it('does not move when the run fails', async () => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    safeFetchMock.mockResolvedValueOnce({ ok: false, status: 503, text: async () => '' });

    await expect(syncThreats(integrationId)).rejects.toThrow('503');
    expect((await integrationRow(integrationId)).threatsReadUntil).toEqual(start);
  });

  it('does not move when the threats were read but could not be stored', async () => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vendorAnswers([newRecord('ok'), record('refused', { classification: 'x'.repeat(61) })]);

    await expect(syncThreats(integrationId)).rejects.toThrow();
    expect((await integrationRow(integrationId)).threatsReadUntil).toEqual(start);
    expect(await threatsOf(integrationId)).toEqual([]);
    expect(await announced()).toEqual([]);
  });
});

describe('a threat that was stored but not active', () => {
  it('is announced when it becomes active within a day after it was reported', async () => {
    const { integrationId } = await seed({ startedAt: minutesAgo(5) });
    const createdAt = minutesAgo(60).toISOString();
    vendorAnswers([record('t', { createdAt, updatedAt: minutesAgo(4).toISOString(), incidentStatus: 'in_progress' })]);
    await syncThreats(integrationId);
    expect(await announced()).toEqual([]);

    vendorAnswers([record('t', { createdAt, updatedAt: minutesAgo(1).toISOString() })]);
    await syncThreats(integrationId);
    await syncThreats(integrationId);
    expect(await announced()).toEqual(['t']);
  });

  it('is active again but not announced when an old one is reopened', async () => {
    const { integrationId } = await seed();
    vendorAnswers([record('t', { incidentStatus: 'resolved' })]);
    await syncThreats(integrationId);

    vendorAnswers([record('t', { updatedAt: minutesAgo(1).toISOString() })]);
    await syncThreats(integrationId);
    expect((await threatsOf(integrationId))[0]!.status).toBe('active');
    expect(await announced()).toEqual([]);
  });
});

describe('two threat runs at the same time', () => {
  it('store and announce a threat once', async () => {
    const { integrationId } = await seed({ startedAt: minutesAgo(5) });
    const at = minutesAgo(1).toISOString();
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    safeFetchMock.mockImplementation(async () => {
      await gate;
      return { ok: true, json: async () => ({ data: [newRecord('t', at)], pagination: {} }) };
    });
    const runs = Promise.all([syncThreats(integrationId), syncThreats(integrationId)]);
    await vi.waitFor(() => expect(safeFetchMock).toHaveBeenCalledTimes(2));

    // Both have read the threat and wait for the integration row at the same moment.
    await getTestDb().transaction(async (tx) => {
      await tx.select({ id: s1Integrations.id }).from(s1Integrations)
        .where(eq(s1Integrations.id, integrationId)).for('no key update');
      answer();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await runs;

    expect(await threatsOf(integrationId)).toHaveLength(1);
    expect(await announced()).toEqual(['t']);
  });

  it('the later one waits for the first, also when that has not committed yet', async () => {
    const { orgId, integrationId } = await seed({ startedAt: minutesAgo(5) });
    let firstRun: Promise<unknown> | undefined;
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });

    // The first run, held open before its commit: integration row locked, threat stored.
    const second = whileReading(integrationId, [newRecord('t')], async () => {
      firstRun = getTestDb().transaction(async (tx) => {
        await tx.select({ id: s1Integrations.id }).from(s1Integrations)
          .where(eq(s1Integrations.id, integrationId)).for('no key update');
        locked();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await tx.insert(s1Threats).values({ orgId, integrationId, s1ThreatId: 't', status: 'active', detectedAt: minutesAgo(1) });
      });
      await isLocked;
    });
    await firstRun;
    await second;

    expect(await threatsOf(integrationId)).toHaveLength(1);
    expect(await announced()).toEqual([]); // the first run announces it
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

const setIntegration = (integrationId: string, values: Partial<typeof s1Integrations.$inferInsert>) =>
  getTestDb().update(s1Integrations).set(values).where(eq(s1Integrations.id, integrationId));

describe('an answer that is older than what is stored', () => {
  it('changes neither the threat nor the reading position, and announces nothing', async () => {
    const { integrationId } = await seed({ startedAt: minutesAgo(5) });
    const createdAt = minutesAgo(4).toISOString();
    let afterNewer!: Awaited<ReturnType<typeof integrationRow>>;

    await whileReading(integrationId, [record('t', { createdAt, updatedAt: createdAt })], async () => {
      vendorAnswers([record('t', { createdAt, updatedAt: minutesAgo(1).toISOString(), incidentStatus: 'resolved' })]);
      await syncThreats(integrationId);
      afterNewer = await integrationRow(integrationId);
    });

    expect((await threatsOf(integrationId))[0]!.status).toBe('resolved');
    expect(await announced()).toEqual([]);
    expect((await integrationRow(integrationId)).threatsReadUntil).toEqual(afterNewer.threatsReadUntil);
  });
});

describe('an integration that changes while its threats are read', () => {
  it.each([
    ['disconnected', { isActive: false }],
    ['at another console', { managementUrl: 'https://other.sentinelone.net' }],
  ])('%s: the answer is dropped', async (_name, change) => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    await whileReading(integrationId, [newRecord('t')], () => setIntegration(integrationId, change));

    expect(await threatsOf(integrationId)).toEqual([]);
    expect(await announced()).toEqual([]);
    expect((await integrationRow(integrationId)).threatsReadUntil).toEqual(start);
  });

  it('is read from the beginning at its new console address, also after a reconnect', async () => {
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    await setIntegration(integrationId, { managementUrl: 'https://other.sentinelone.net' });
    await syncThreats(integrationId);
    await syncThreats(integrationId);
    expect(askedSince()).toEqual([null, expect.any(String)]);
    expect((await integrationRow(integrationId)).threatsReadConsole).toBe('https://other.sentinelone.net');
  });
});

describe('the organization and the device of a threat', () => {
  it('a threat of an agent that is not stored yet is stored at once, and gets its device later', async () => {
    const { orgId, integrationId } = await seed({ agents: false });
    const site = await createSite({ orgId });
    const device = await createDevice({ orgId, siteId: site.id });
    vendorAnswers([record('t')]);
    await syncThreats(integrationId);
    expect((await threatsOf(integrationId)).map((t) => [t.orgId, t.deviceId])).toEqual([[orgId, null]]);

    await getTestDb().insert(s1Agents).values({ orgId, integrationId, s1AgentId: 'agent-1', deviceId: device.id });
    vendorAnswers([]);
    await syncThreats(integrationId);
    expect((await threatsOf(integrationId)).map((t) => t.deviceId)).toEqual([device.id]);
  });

  it('goes by the organization its site is mapped to now, without the device of the former one', async () => {
    const { orgId, integrationId } = await seed({ agents: false });
    const site = await createSite({ orgId });
    const device = await createDevice({ orgId, siteId: site.id });
    await getTestDb().insert(s1Agents).values({ orgId, integrationId, s1AgentId: 'agent-1', deviceId: device.id });
    vendorAnswers([record('t')]);
    await syncThreats(integrationId);
    expect((await threatsOf(integrationId)).map((t) => [t.orgId, t.deviceId])).toEqual([[orgId, device.id]]);

    const { partnerId } = await integrationRow(integrationId);
    const other = await createOrganization({ partnerId });
    await getTestDb().update(s1OrgMappings).set({ orgId: other.id }).where(eq(s1OrgMappings.integrationId, integrationId));
    await syncThreats(integrationId);
    expect((await threatsOf(integrationId)).map((t) => [t.orgId, t.deviceId])).toEqual([[other.id, null]]);
  });

  it('a site that is mapped later gets its older threats, once, also after agent syncs', async () => {
    const { orgId, integrationId } = await seed({ agents: false, mapped: false });
    const setOrg = (to: string | null) => getTestDb().update(s1OrgMappings)
      .set({ orgId: to, updatedAt: new Date() }).where(eq(s1OrgMappings.integrationId, integrationId));
    vendorAnswers([record('t')]);
    await syncThreats(integrationId);
    await syncThreats(integrationId);
    expect(askedSince()).toEqual([null, expect.any(String)]);
    expect(await threatsOf(integrationId)).toEqual([]);

    await setOrg(orgId);
    safeFetchMock.mockClear();
    await syncThreats(integrationId);
    // What every agent sync does to the row.
    await getTestDb().update(s1OrgMappings).set({ updatedAt: new Date() }).where(eq(s1OrgMappings.integrationId, integrationId));
    await syncThreats(integrationId);
    expect(askedSince()).toEqual([null, expect.any(String)]);
    expect(await threatsOf(integrationId)).toHaveLength(1);

    // Unmapped for one run, then mapped to the same organization again.
    await setOrg(null);
    await syncThreats(integrationId);
    await setOrg(orgId);
    safeFetchMock.mockClear();
    await syncThreats(integrationId);
    expect(askedSince()).toEqual([null]);
  });
});

/** A console that filters, sorts and pages as asked. */
function vendorHolds(records: ReturnType<typeof record>[], pageSize: number) {
  const changed = (r: ReturnType<typeof record>) => String(r.threatInfo.updatedAt);
  safeFetchMock.mockImplementation(async (raw: string) => {
    const query = new URL(raw).searchParams;
    const since = query.get('updatedAt__gte');
    const direction = query.get('sortOrder') === 'desc' ? -1 : 1;
    const found = records
      .filter((r) => !since || changed(r) >= since)
      .sort((x, y) => direction * changed(x).localeCompare(changed(y)));
    const offset = Number(query.get('cursor') ?? 0);
    const next = offset + pageSize;
    return {
      ok: true,
      json: async () => ({
        data: found.slice(offset, next),
        pagination: { nextCursor: next < found.length ? String(next) : null },
      }),
    };
  });
}

describe('a console with more threats than one run may read', () => {
  it('is read to the end over several runs, without an event for an old threat', async () => {
    process.env.S1_SYNC_MAX_PAGES = '1';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { integrationId } = await seed();
    const old = Array.from({ length: 6 }, (_, i) => {
      const at = `2025-01-0${i + 1}T08:00:00.000Z`;
      return record(`old-${i + 1}`, { createdAt: at, identifiedAt: at, updatedAt: at });
    });
    // Reported long ago, changed just now: not news either.
    const touched = record('touched', { updatedAt: minutesAgo(2).toISOString() });
    vendorHolds([newRecord('new'), touched, ...old], 3);

    const seen: number[] = [];
    const status: Array<string | null> = [];
    for (let i = 0; i < 6 && status.at(-1) !== 'success'; i += 1) {
      await syncThreats(integrationId);
      seen.push((await threatsOf(integrationId)).length);
      const row = await integrationRow(integrationId);
      status.push(row.lastSyncStatus);
      if (row.lastSyncStatus === 'partial') expect(row.threatsNewsSince).toBeNull();
    }

    expect(seen).toEqual([3, 5, 7, 8]);
    expect(status).toEqual(['partial', 'partial', 'partial', 'success']);
    expect(await announced()).toEqual(['new']);
    expect((await integrationRow(integrationId)).threatsNewsSince).not.toBeNull();
  });
});

describe('a page the vendor answers wrongly', () => {
  const T1 = minutesAgo(4).toISOString();
  const T2 = minutesAgo(3).toISOString();
  const both = () => [newRecord('t1', T1), newRecord('t2', T2)];
  /** The answer to the request with this cursor is replaced; all others are good. */
  function vendorSpoils(cursor: string | null, body: Record<string, unknown>) {
    vendorHolds(both(), 1);
    const answer = safeFetchMock.getMockImplementation()!;
    safeFetchMock.mockImplementation(async (raw: string) =>
      new URL(raw).searchParams.get('cursor') === cursor ? { ok: true, json: async () => body } : answer(raw));
  }

  it('a page without a list fails the run: nothing is stored, and the next run reads all again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    vendorSpoils('1', { data: { t2: {} }, pagination: {} });

    await expect(syncThreats(integrationId)).rejects.toThrow('/web/api/v2.1/threats');
    expect(await threatsOf(integrationId)).toEqual([]);
    expect(await getTestDb().select().from(eventDeliveryReceipts)).toEqual([]);
    expect(await integrationRow(integrationId)).toMatchObject({
      threatsReadUntil: start, threatsNewsSince: start, lastSyncStatus: 'error',
    });

    vendorHolds(both(), 1);
    await syncThreats(integrationId);
    await syncThreats(integrationId);
    expect(await threatsOf(integrationId)).toHaveLength(2);
    expect((await announced()).sort()).toEqual(['t1', 't2']);
  });

  it('an empty page that names a next one: the position stays at the last threat read, and the next run goes on there', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    vendorSpoils('1', { data: [], pagination: { nextCursor: '2' } });

    await syncThreats(integrationId);
    expect((await threatsOf(integrationId)).map((t) => t.s1ThreatId)).toEqual(['t1']);
    const row = await integrationRow(integrationId);
    expect(row).toMatchObject({ threatsReadUntil: new Date(T1), threatsNewsSince: start, lastSyncStatus: 'partial' });
    expect(row.lastSyncError).not.toMatch(/limit/i);

    safeFetchMock.mockClear();
    vendorHolds(both(), 1);
    await syncThreats(integrationId);
    expect(askedSince()[0]).toBe(T1);
    expect(await threatsOf(integrationId)).toHaveLength(2);
    expect((await announced()).sort()).toEqual(['t1', 't2']);
  });

  it.each([
    ['with a position', minutesAgo(5)],
    ['on the first reading', null],
  ])('an empty first page that names a next one moves nothing, %s', async (_name, start) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { integrationId } = await seed({ startedAt: start });
    vendorSpoils(null, { data: [], pagination: { nextCursor: '1' } });

    await syncThreats(integrationId);
    expect(await integrationRow(integrationId)).toMatchObject({
      threatsReadUntil: start, threatsNewsSince: start, lastSyncStatus: 'partial',
    });
    expect(warnSpy.mock.calls.map(String).join('\n')).not.toContain('S1_SYNC_MAX_PAGES');
  });
});

describe('the event of a threat', () => {
  const receipts = () => getTestDb().select().from(eventDeliveryReceipts);

  it('goes out when the run dies after it stored the threat, and names it', async () => {
    const { orgId, integrationId } = await seed({ startedAt: minutesAgo(5) });
    vendorAnswers([newRecord('t')]);
    die.afterCommit = true;
    await syncThreats(integrationId);
    die.afterCommit = false;
    expect(await threatsOf(integrationId)).toHaveLength(1);
    expect(received).not.toHaveBeenCalled();
    expect(await receipts()).toHaveLength(1);

    // The threat itself is not new to the next run; the regular pass has the event.
    await syncThreats(integrationId);
    await getTestDb().update(eventDeliveryReceipts).set({ nextAttemptAt: sql`now()` });
    await runOwedDeliveries();
    expect(await announced()).toEqual(['t']);
    expect(received.mock.calls[0]![0]).toMatchObject({
      type: 's1.threat_detected', orgId, payload: { integrationId, s1ThreatId: 't', severity: 'high' },
    });
  });

  it('does not go out when the run dies before the commit; the next run announces it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const start = minutesAgo(5);
    const { integrationId } = await seed({ startedAt: start });
    vendorAnswers([newRecord('t')]);
    die.beforeCommit = true;
    await expect(syncThreats(integrationId)).rejects.toThrow('died before the commit');
    die.beforeCommit = false;
    expect(await threatsOf(integrationId)).toEqual([]);
    expect(await receipts()).toEqual([]);
    expect(await announced()).toEqual([]);
    expect((await integrationRow(integrationId)).threatsReadUntil).toEqual(start);

    await syncThreats(integrationId);
    expect(await announced()).toEqual(['t']);
  });

  it('does not go out again for a threat that comes again, also when its detection date was corrected', async () => {
    const { integrationId } = await seed({ startedAt: minutesAgo(5) });
    const at = minutesAgo(3).toISOString();
    vendorAnswers([newRecord('t', at)]);
    await syncThreats(integrationId);
    await syncThreats(integrationId);
    vendorAnswers([record('t', { createdAt: at, updatedAt: at, identifiedAt: minutesAgo(4).toISOString() })]);
    await syncThreats(integrationId);
    expect(await announced()).toEqual(['t']);
  });

  it('does not go out again for a threat that is closed and reopened on the day it was reported', async () => {
    const { integrationId } = await seed({ startedAt: minutesAgo(5) });
    const at = minutesAgo(4).toISOString();
    const changed = (n: number, incidentStatus: string) =>
      vendorAnswers([record('t', { createdAt: at, identifiedAt: at, updatedAt: minutesAgo(n).toISOString(), incidentStatus })]);
    changed(4, 'unresolved');
    await syncThreats(integrationId);
    changed(3, 'resolved');
    await syncThreats(integrationId);
    changed(2, 'unresolved');
    await syncThreats(integrationId);
    expect((await threatsOf(integrationId))[0]!.status).toBe('active');
    expect(await announced()).toEqual(['t']);
  });

  it('is sent for a threat reported while the sync was down for longer than a day', async () => {
    const { integrationId } = await seed({ startedAt: minutesAgo(3 * 24 * 60) });
    vendorAnswers([newRecord('during', minutesAgo(2 * 24 * 60).toISOString())]);
    await syncThreats(integrationId);
    expect(await announced()).toEqual(['during']);
  });
});
