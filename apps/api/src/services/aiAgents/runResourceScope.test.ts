import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { AiAgentTriggers } from '@breeze/shared';

const state = vi.hoisted(() => ({ rows: [] as unknown[][], conditions: [] as SQL[], groups: [] as string[] }));
const runOutsideDbContext = vi.hoisted(() => vi.fn((fn: () => unknown) => fn()));
const withSystemDbAccessContext = vi.hoisted(() => vi.fn((fn: () => unknown) => fn()));
const getCurrentDbAccessContext = vi.hoisted(() =>
  vi.fn<() => { scope: string } | undefined>(() => undefined));
const executionGroupsAmong = vi.hoisted(() => vi.fn<(deviceId: string, groupIds: readonly string[]) => Promise<string[]>>());
vi.mock('../executionGroupMembers', () => ({ executionGroupsAmong }));
vi.mock('../../db', () => ({
  runOutsideDbContext,
  withSystemDbAccessContext,
  getCurrentDbAccessContext,
  db: { select: () => ({ from: () => ({ where: (condition: SQL) => {
    state.conditions.push(condition);
    const rows = state.rows.shift() ?? [];
    return { limit: async () => rows, then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve) };
  } }) }) },
}));
import { agentRunMatchesResourceScope } from './runResourceScope';
const triggers = (over: Partial<AiAgentTriggers> = {}): AiAgentTriggers => ({
  alertSeverities: ['critical'], respectMaintenanceWindows: true, ...over,
});
beforeEach(() => {
  state.rows = [];
  state.conditions = [];
  state.groups = [];
  vi.clearAllMocks();
  executionGroupsAmong.mockImplementation(async (_id, groupIds) => groupIds.filter((g) => state.groups.includes(g)));
  getCurrentDbAccessContext.mockReturnValue(undefined);
});

describe('agent run resource scope', () => {
  it('preserves explicitly unrestricted org runs', async () => {
    expect(await agentRunMatchesResourceScope(triggers(), 'org-a', null)).toBe(true);
    expect(state.conditions).toEqual([]);
  });
  it.each(['siteIds', 'deviceTags', 'deviceGroupIds'] as const)('refuses device-less %s scope', async (key) => {
    expect(await agentRunMatchesResourceScope(triggers({ [key]: ['a'] }), 'org-a', null)).toBe(false);
    expect(state.conditions).toEqual([]);
  });
  it.each(['siteIds', 'deviceTags', 'deviceGroupIds'] as const)('empty merged %s scope denies without reads', async (key) => {
    expect(await agentRunMatchesResourceScope(triggers({ [key]: [] }), 'org-a', 'device-a')).toBe(false);
    expect(state.conditions).toEqual([]);
  });
  it('requires all configured restrictions, pins the device read to the org/device and judges groups on the device', async () => {
    state.rows = [[{ siteId: 'site-a', tags: ['prod'] }]];
    state.groups = ['group-a'];
    expect(await agentRunMatchesResourceScope(triggers({ siteIds: ['site-a'], deviceTags: ['prod'], deviceGroupIds: ['group-a'] }), 'org-a', 'device-a')).toBe(true);
    for (const condition of state.conditions) {
      const sql = new PgDialect().sqlToQuery(condition);
      expect(sql.params).toEqual(['device-a', 'org-a']);
    }
    expect(state.conditions).toHaveLength(1);
    expect(executionGroupsAmong).toHaveBeenCalledWith('device-a', ['group-a']);
  });
  it('reads straight through when the caller is already system-scoped (no second pooled connection)', async () => {
    // #1105 shape: re-entering from inside a system context double-holds a
    // pooled connection for no visibility gain — same skip branch, same
    // reason, as `resolveEffectiveAgentSystem`.
    getCurrentDbAccessContext.mockReturnValue({ scope: 'system' });
    state.rows = [[{ siteId: 'site-a', tags: ['prod'] }]];
    expect(await agentRunMatchesResourceScope(triggers({ siteIds: ['site-a'] }), 'org-a', 'device-a')).toBe(true);
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
    expect(state.conditions).toHaveLength(1);
  });

  it('establishes system visibility when the caller is in a request context', async () => {
    getCurrentDbAccessContext.mockReturnValue({ scope: 'organization' });
    state.rows = [[{ siteId: 'site-a', tags: ['prod'] }]];
    expect(await agentRunMatchesResourceScope(triggers({ siteIds: ['site-a'] }), 'org-a', 'device-a')).toBe(true);
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
  });

  it('refuses a moved device even when both sites are in policy, because auth is pinned to the old site', async () => {
    state.rows = [[{ siteId: 'site-b', tags: [] }]];
    expect(await agentRunMatchesResourceScope(triggers({ siteIds: ['site-a', 'site-b'] }), 'org-a', 'device-a', 'site-a')).toBe(false);
  });
  it.each<[string, Array<{ siteId: string; tags: string[] }>, Partial<AiAgentTriggers>]>([
    ['missing or cross-org device', [], { siteIds: ['site-a'] }],
    ['moved site', [{ siteId: 'site-b', tags: ['prod'] }], { siteIds: ['site-a'] }],
    ['removed tag', [{ siteId: 'site-a', tags: [] }], { deviceTags: ['prod'] }],
    ['removed group', [{ siteId: 'site-a', tags: ['prod'] }], { deviceGroupIds: ['group-a'] }],
  ])('denies %s', async (_name, rows, filter) => {
    state.rows = [[...rows]];
    expect(await agentRunMatchesResourceScope(triggers(filter), 'org-a', 'device-a')).toBe(false);
  });
});
