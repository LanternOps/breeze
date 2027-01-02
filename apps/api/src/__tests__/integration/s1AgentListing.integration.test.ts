/**
 * #16037: a SentinelOne console with more agents than one sync run may read is read
 * to the end over several runs, on real Postgres and through the real client. Only
 * the HTTP call is replaced, by a console that sorts, filters and pages.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));
vi.mock('../../services/urlSafety', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/urlSafety')>()),
  safeFetch: safeFetchMock,
}));

import { processSyncIntegration } from '../../jobs/s1Sync';
import { s1Agents, s1Integrations, s1OrgMappings } from '../../db/schema';
import { encryptSecret } from '../../services/secretCrypto';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const CONSOLE = 'https://example.sentinelone.net';
const PAGE = 2;
const MAX_PAGES = 2; // four agents in one read
const DAY = 24 * 60 * 60_000;

/** The agents on the console: id to change date. */
let fleet: Map<string, Date>;
let siteOf: (id: string) => string;
/** Runs after each answered agents page. */
let afterPage: (() => void) | null;
/** Awaited before each agents page is answered. */
let beforePage: (() => Promise<void>) | null;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

beforeEach(() => {
  process.env.S1_SYNC_MAX_PAGES = String(MAX_PAGES);
  fleet = new Map();
  siteOf = () => 'site-1';
  afterPage = null;
  beforePage = null;
  safeFetchMock.mockReset().mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (!url.pathname.endsWith('/agents')) return { ok: true, json: async () => ({ data: { sites: [] }, pagination: {} }) };
    await beforePage?.();
    const since = url.searchParams.get('updatedAt__gte');
    const sign = url.searchParams.get('sortOrder') === 'asc' ? 1 : -1;
    const offset = Number(url.searchParams.get('cursor') ?? 0);
    const all = [...fleet].filter(([, at]) => !since || at >= new Date(since)).sort((a, b) => sign * (a[1].getTime() - b[1].getTime()));
    const data = all.slice(offset, offset + PAGE).map(([id, at]) => ({
      id, siteId: siteOf(id), siteName: 'Site', computerName: id, isActive: true, infected: false, activeThreats: 0, updatedAt: at.toISOString(),
    }));
    afterPage?.();
    return { ok: true, json: async () => ({ data, pagination: offset + PAGE < all.length ? { nextCursor: String(offset + PAGE) } : {} }) };
  });
});
afterEach(() => { delete process.env.S1_SYNC_MAX_PAGES; });

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [integration] = await getTestDb().insert(s1Integrations).values({
    partnerId: partner.id, name: 'S1', managementUrl: CONSOLE,
    apiTokenEncrypted: encryptSecret('s1-token', { aad: 's1_integrations.api_token_encrypted' }),
  }).returning();
  await getTestDb().insert(s1OrgMappings).values({ integrationId: integration!.id, partnerId: partner.id, s1SiteId: 'site-1', orgId: org.id });
  return { orgId: org.id, id: integration!.id };
}

const run = (id: string) => processSyncIntegration({ type: 'sync-integration', integrationId: id, syncAgents: true, syncThreats: false });
const stateOf = async (id: string) => (await getTestDb().select().from(s1Integrations).where(eq(s1Integrations.id, id)))[0]!;
const agentsOf = async (id: string) => Object.fromEntries(
  (await getTestDb().select().from(s1Agents).where(eq(s1Agents.integrationId, id))).map((a) => [a.s1AgentId, a.status]));
const addOld = (t: { orgId: string; id: string }, s1AgentId: string) =>
  getTestDb().insert(s1Agents).values({ orgId: t.orgId, integrationId: t.id, s1AgentId, status: 'online' });
/** Ten agents, changed 20, 19, ... 11 days ago. */
const tenAgents = () => { for (let i = 0; i < 10; i++) fleet.set(`a${i}`, daysAgo(20 - i)); };

describe('a console with more agents than one run may read (#16037)', () => {
  it('is read to the end over several runs, and only then is a gone agent marked absent', async () => {
    const t = await seed();
    tenAgents();
    await addOld(t, 'gone');

    await run(t.id);
    expect(Object.keys(await agentsOf(t.id)).sort()).toEqual(['a0', 'a1', 'a2', 'a3', 'gone']);
    expect(await stateOf(t.id)).toMatchObject({ lastSyncStatus: 'partial', lastFullAgentSyncAt: null, agentListingReadUntil: fleet.get('a3') });

    await run(t.id);
    expect((await agentsOf(t.id)).gone).toBe('online');

    await run(t.id);
    const agents = await agentsOf(t.id);
    expect(Object.keys(agents)).toHaveLength(11);
    expect(Object.entries(agents).filter(([, status]) => status === 'absent')).toEqual([['gone', 'absent']]);
    const state = await stateOf(t.id);
    expect(state).toMatchObject({ lastSyncStatus: 'success', agentListingStartedAt: null, agentListingReadUntil: null });
    expect(state.lastFullAgentSyncAt).not.toBeNull();

    // The next run asks only for the changes.
    safeFetchMock.mockClear();
    await run(t.id);
    const asked = safeFetchMock.mock.calls.map(([url]) => new URL(url as string)).filter((u) => u.pathname.endsWith('/agents'));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.searchParams.get('updatedAt__gte')).toBe(state.agentsReadUntil!.toISOString());
  });

  it('an agent that changes stays fresh while the listing is under way, and is never taken for gone', async () => {
    const t = await seed();
    tenAgents();
    await run(t.id);
    for (let i = 0; i < 4; i++) {
      fleet.set('a9', new Date()); // always behind the position
      await run(t.id);
      expect((await agentsOf(t.id)).a9).toBe('online');
    }
    expect((await stateOf(t.id)).lastFullAgentSyncAt).not.toBeNull();
    expect(Object.values(await agentsOf(t.id))).not.toContain('absent');
  });

  it('does not take the listing for complete at its own start while the list goes on', async () => {
    const t = await seed();
    // Every agent changes after each page, so no read reaches the end.
    tenAgents();
    await addOld(t, 'unseen');
    afterPage = () => { for (const id of fleet.keys()) fleet.set(id, new Date(Date.now() + 1000 + Number(id.slice(1)))); };
    for (let i = 0; i < 3; i++) await run(t.id);
    expect((await stateOf(t.id)).lastFullAgentSyncAt).toBeNull();
    expect((await agentsOf(t.id)).unseen).toBe('online');
  });

  it('stores an agent once when two pages return it', async () => {
    const t = await seed();
    fleet.set('a0', daysAgo(3)).set('a1', daysAgo(2)).set('a2', daysAgo(1));
    afterPage = () => { afterPage = null; fleet.set('b', daysAgo(4)); }; // shifts a1 onto the second page too
    await run(t.id);
    expect((await agentsOf(t.id)).a1).toBe('online');
    expect((await stateOf(t.id)).lastSyncStatus).toBe('success');
  });

  it('starts again when the console answers with nothing in the middle, and marks no agent absent', async () => {
    const t = await seed();
    tenAgents();
    for (const id of ['a8', 'a9']) await addOld(t, id);
    await run(t.id);
    const all = fleet;
    fleet = new Map(); // the token lost its access to the sites
    await run(t.id);
    expect(Object.values(await agentsOf(t.id))).not.toContain('absent');
    expect(await stateOf(t.id)).toMatchObject({ lastFullAgentSyncAt: null, agentListingReadUntil: null });

    fleet = all;
    fleet.delete('a9');
    for (let i = 0; i < 2; i++) await run(t.id);
    expect((await stateOf(t.id)).lastFullAgentSyncAt).toBeNull();
    await run(t.id);
    expect((await stateOf(t.id)).lastFullAgentSyncAt).not.toBeNull();
    expect(Object.entries(await agentsOf(t.id)).filter(([, status]) => status === 'absent')).toEqual([['a9', 'absent']]);
  });

  it('does not store a position read with a token that was replaced meanwhile', async () => {
    const t = await seed();
    tenAgents();
    const other = encryptSecret('s1-token-2', { aad: 's1_integrations.api_token_encrypted' });
    let replaced: Promise<unknown> = Promise.resolve();
    afterPage = () => {
      afterPage = null;
      replaced = Promise.resolve(getTestDb().update(s1Integrations).set({ apiTokenEncrypted: other }).where(eq(s1Integrations.id, t.id)).execute());
    };
    await run(t.id);
    await replaced;
    expect(await stateOf(t.id)).toMatchObject({ agentListingStartedAt: null, agentListingReadUntil: null });
  });

  it('starts again on another console', async () => {
    const t = await seed();
    tenAgents();
    await run(t.id);
    const other = 'https://other.sentinelone.net';
    await getTestDb().update(s1Integrations).set({ managementUrl: other }).where(eq(s1Integrations.id, t.id));
    fleet = new Map([['n1', daysAgo(40)]]);
    await run(t.id);
    expect(await agentsOf(t.id)).toMatchObject({ n1: 'online', a0: 'absent', a3: 'absent' });
    expect((await stateOf(t.id)).agentsReadConsole).toBe(other);
  });

  it('keeps an agent the console returns for a site that lost its mapping', async () => {
    const t = await seed();
    await addOld(t, 'a0');
    fleet.set('a0', daysAgo(3));
    siteOf = () => 'site-unmapped';
    await run(t.id);
    expect(await agentsOf(t.id)).toEqual({ a0: 'online' });
  });

  it('two runs at the same time do not move the listing twice', async () => {
    const t = await seed();
    tenAgents();
    // No page is answered before both runs have read the state.
    let asked = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => { open = resolve; });
    beforePage = () => { if (++asked === 2) open(); return both; };
    await Promise.all([run(t.id), run(t.id)]);
    expect((await stateOf(t.id)).agentListingReadUntil).toEqual(fleet.get('a3'));
    const rows = await getTestDb().select().from(s1Agents).where(and(eq(s1Agents.integrationId, t.id), eq(s1Agents.status, 'absent')));
    expect(rows).toEqual([]);
  });
});
