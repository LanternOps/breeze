import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentToolCatalogDto, AgentToolOperationDto } from '@breeze/shared';

/**
 * Agent tool grants W2 (#13236): the agents-list badge count. Each
 * organization row is counted against ITS OWN partner's live baseline for its
 * kind (planning decision 8), never the caller's partner, in two reads for the
 * page however many rows or partners there are.
 */

const state = vi.hoisted(() => ({
  reads: [] as string[],
  orgs: [] as Array<{ id: string; partnerId: string | null }>,
  baselines: [] as Array<{ partnerId: string | null; kind: string; toolAllowlist: unknown }>,
}));

vi.mock('../../db/schema', () => ({
  aiAgents: { __table: 'ai_agents', partnerId: 'ai_agents.partner_id', kind: 'ai_agents.kind', toolAllowlist: 'ai_agents.tool_allowlist', orgId: 'ai_agents.org_id', disabledAt: 'ai_agents.disabled_at' },
  organizations: { __table: 'organizations', id: 'organizations.id', partnerId: 'organizations.partner_id' },
}));

vi.mock('../../db', () => ({
  db: {
    select: () => ({
      from: (table: { __table: string }) => ({
        where: async () => {
          state.reads.push(table.__table);
          return table.__table === 'organizations' ? state.orgs : state.baselines;
        },
      }),
    }),
  },
}));

const op = (key: string, action: string | null): AgentToolOperationDto => ({
  key, action, tier: 3, readOnly: false, policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false,
});
const catalog: AgentToolCatalogDto = {
  capabilities: [{ id: 'tickets', tone: 'standard' }, { id: 'network', tone: 'standard' }],
  tools: [
    {
      name: 'manage_tickets', capability: 'tickets', tier: 3, readOnly: false,
      operations: [op('manage_tickets:create', 'create'), op('manage_tickets:close', 'close'), op('manage_tickets:merge', 'merge')],
    },
    { name: 'scan_network', capability: 'network', tier: 3, readOnly: false, operations: [op('scan_network', null)] },
  ],
  presets: { triage: [], patch: [], helpdesk: [], designer: [], research: [], troubleshoot: [] },
  unreachableTools: [],
};
vi.mock('./agentToolCatalog', () => ({ buildAgentToolCatalog: () => catalog }));

import { loadUngrantedOperationCounts, type UngrantedCountRow } from './toolGrantReview';

const row = (over: Partial<UngrantedCountRow> & { id: string }): UngrantedCountRow => ({
  orgId: null, partnerId: null, kind: 'triage', toolAllowlist: [], toolCapabilitiesChosen: [], ...over,
});

beforeEach(() => {
  state.reads = [];
  state.orgs = [];
  state.baselines = [];
});

describe('loadUngrantedOperationCounts', () => {
  it('partner row: counted against the whole catalog, with no read', async () => {
    const counts = await loadUngrantedOperationCounts([
      row({ id: 'p-row', partnerId: 'P1', toolAllowlist: ['manage_tickets:create', 'manage_tickets:close'], toolCapabilitiesChosen: ['tickets'] }),
      row({ id: 'p-none', partnerId: 'P1', toolAllowlist: ['manage_tickets:create'], toolCapabilitiesChosen: [] }),
      row({ id: 'p-held', partnerId: 'P1', toolAllowlist: ['manage_tickets', 'scan_network'], toolCapabilitiesChosen: ['tickets', 'network'] }),
    ]);
    expect(counts.get('p-row')).toBe(1);
    expect(counts.get('p-none')).toBe(0);
    expect(counts.get('p-held')).toBe(0);
    expect(state.reads).toEqual([]);
  });

  it('two partners, same kind, different baselines: each organization row is counted against its own partner', async () => {
    state.orgs = [{ id: 'oA', partnerId: 'PA' }, { id: 'oB', partnerId: 'PB' }];
    state.baselines = [
      // PA's ceiling holds every tickets operation; PB's holds only create.
      { partnerId: 'PA', kind: 'triage', toolAllowlist: ['manage_tickets'] },
      { partnerId: 'PB', kind: 'triage', toolAllowlist: ['manage_tickets:create'] },
    ];
    const rows = [
      row({ id: 'rA', orgId: 'oA', toolAllowlist: [], toolCapabilitiesChosen: ['tickets'] }),
      row({ id: 'rB', orgId: 'oB', toolAllowlist: [], toolCapabilitiesChosen: ['tickets'] }),
    ];
    const counts = await loadUngrantedOperationCounts(rows);
    expect(counts.get('rA')).toBe(3);
    expect(counts.get('rB')).toBe(1);

    // Swapping the baselines swaps the counts.
    state.baselines = [
      { partnerId: 'PA', kind: 'triage', toolAllowlist: ['manage_tickets:create'] },
      { partnerId: 'PB', kind: 'triage', toolAllowlist: ['manage_tickets'] },
    ];
    const swapped = await loadUngrantedOperationCounts(rows);
    expect(swapped.get('rA')).toBe(1);
    expect(swapped.get('rB')).toBe(3);
  });

  it('a baseline of another kind is not this row’s ceiling: no baseline for (partner, kind) gives null', async () => {
    state.orgs = [{ id: 'oA', partnerId: 'PA' }];
    state.baselines = [{ partnerId: 'PA', kind: 'patch', toolAllowlist: ['manage_tickets'] }];
    const counts = await loadUngrantedOperationCounts([
      row({ id: 'rA', orgId: 'oA', kind: 'triage', toolCapabilitiesChosen: ['tickets'] }),
    ]);
    expect(counts.get('rA')).toBeNull();
  });

  it('organization whose partner cannot be read gives null', async () => {
    state.orgs = [];
    const counts = await loadUngrantedOperationCounts([
      row({ id: 'rA', orgId: 'oX', toolCapabilitiesChosen: ['tickets'] }),
    ]);
    expect(counts.get('rA')).toBeNull();
  });

  it('organization row with nothing chosen is 0 and costs no read', async () => {
    const counts = await loadUngrantedOperationCounts([row({ id: 'rA', orgId: 'oA', toolCapabilitiesChosen: [] })]);
    expect(counts.get('rA')).toBe(0);
    expect(state.reads).toEqual([]);
  });

  it.each([1, 5, 50])('exactly two reads for a page of %i organization rows', async (n) => {
    state.orgs = Array.from({ length: n }, (_, i) => ({ id: `o${i}`, partnerId: i % 2 === 0 ? 'PA' : 'PB' }));
    state.baselines = [
      { partnerId: 'PA', kind: 'triage', toolAllowlist: ['manage_tickets'] },
      { partnerId: 'PB', kind: 'triage', toolAllowlist: ['manage_tickets'] },
    ];
    const rows = Array.from({ length: n }, (_, i) =>
      row({ id: `r${i}`, orgId: `o${i}`, toolAllowlist: ['manage_tickets:create'], toolCapabilitiesChosen: ['tickets'] }));
    const counts = await loadUngrantedOperationCounts(rows);
    expect(state.reads).toEqual(['organizations', 'ai_agents']);
    expect([...counts.values()]).toEqual(Array.from({ length: n }, () => 2));
  });

  it('takes no auth: a system caller and a partner caller listing the same rows get the same counts', async () => {
    // The function's only inputs are the rows; nothing keys on a caller
    // partner. This pins the signature so a later `auth.partnerId` parameter
    // has to change this test.
    expect(loadUngrantedOperationCounts.length).toBe(1);
  });
});
