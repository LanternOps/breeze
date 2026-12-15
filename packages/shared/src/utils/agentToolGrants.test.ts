import { describe, it, expect } from 'vitest';
import type { AgentCeilingDto, AgentToolCatalogDto, AgentToolOperationDto } from '../types/aiAgents';
import { chosenCapabilities, ungrantedOperationsByCapability } from './agentToolGrants';

const op = (key: string, action: string | null, readOnly = false): AgentToolOperationDto => ({
  key,
  action,
  tier: readOnly ? 1 : 3,
  readOnly,
  policyDecidable: false,
  actEligible: false,
  actRequiresAuthorizedScripts: false,
});

// Synthetic catalog: `tickets` has one multi-action tool (with a read-only
// action) and one single-operation tool; `alerts_monitoring` has one tool; a
// `flow__` tool sits in `automations_reports` beside a real tool.
const catalog: AgentToolCatalogDto = {
  capabilities: [
    { id: 'tickets', tone: 'standard' },
    { id: 'alerts_monitoring', tone: 'standard' },
    { id: 'automations_reports', tone: 'standard' },
  ],
  tools: [
    {
      name: 'manage_tickets',
      capability: 'tickets',
      tier: 3,
      readOnly: false,
      operations: [
        op('manage_tickets:list', 'list', true),
        op('manage_tickets:create', 'create'),
        op('manage_tickets:close', 'close'),
        op('manage_tickets:merge', 'merge'),
      ],
    },
    { name: 'assign_ticket', capability: 'tickets', tier: 3, readOnly: false, operations: [op('assign_ticket', null)] },
    {
      name: 'manage_alerts',
      capability: 'alerts_monitoring',
      tier: 3,
      readOnly: false,
      operations: [op('manage_alerts:ack', 'ack'), op('manage_alerts:resolve', 'resolve')],
    },
    { name: 'run_report', capability: 'automations_reports', tier: 3, readOnly: false, operations: [op('run_report', null)] },
    { name: 'flow__nightly', capability: 'automations_reports', tier: 2, readOnly: false, operations: [op('flow__nightly', null)] },
  ],
  presets: { triage: [], patch: [], helpdesk: [], designer: [], research: [], troubleshoot: [] },
  unreachableTools: [],
};

const ALL_TICKETS = ['manage_tickets:create', 'manage_tickets:close', 'manage_tickets:merge', 'assign_ticket'];
const ceiling = (toolAllowlist: string[]): AgentCeilingDto => ({ toolAllowlist, supervisedActionKeys: [], scriptIds: [] });

describe('chosenCapabilities', () => {
  it('partner row (no ceiling) holding every tickets operation is chosen in full for tickets only', () => {
    expect(chosenCapabilities(ALL_TICKETS, catalog, null)).toEqual(['tickets']);
  });

  it('one tickets operation missing is not chosen', () => {
    expect(chosenCapabilities(ALL_TICKETS.filter((k) => k !== 'manage_tickets:merge'), catalog, null)).toEqual([]);
  });

  it('organization row: every in-ceiling operation held is chosen even when the ceiling lacks one', () => {
    const c = ceiling(['manage_tickets:create', 'manage_tickets:close', 'assign_ticket']);
    expect(chosenCapabilities(['manage_tickets:create', 'manage_tickets:close', 'assign_ticket'], catalog, c)).toEqual([
      'tickets',
    ]);
  });

  it('a held out-of-ceiling (stale) operation makes it not chosen, mirroring capabilityState "some"', () => {
    const c = ceiling(['manage_tickets:create', 'manage_tickets:close', 'assign_ticket']);
    expect(chosenCapabilities(ALL_TICKETS, catalog, c)).toEqual([]);
  });

  it('a bare multi-action entry holds every action of its tool', () => {
    expect(chosenCapabilities(['manage_tickets', 'assign_ticket'], catalog, null)).toEqual(['tickets']);
    expect(chosenCapabilities(['manage_alerts'], catalog, null)).toEqual(['alerts_monitoring']);
  });

  it('ignores flow__ tools: a capability is judged on its non-flow tools only', () => {
    // run_report held, flow not held → still chosen.
    expect(chosenCapabilities(['run_report'], catalog, null)).toEqual(['automations_reports']);
    // Only the flow held → not chosen.
    expect(chosenCapabilities(['flow__nightly'], catalog, null)).toEqual([]);
  });

  it('returns ids sorted', () => {
    expect(chosenCapabilities(['manage_alerts', 'run_report', ...ALL_TICKETS], catalog, null)).toEqual([
      'alerts_monitoring',
      'automations_reports',
      'tickets',
    ]);
  });

  it('a capability with no in-ceiling operation is never chosen', () => {
    expect(chosenCapabilities([], catalog, ceiling(['manage_alerts:ack']))).toEqual([]);
  });
});

describe('ungrantedOperationsByCapability', () => {
  it('returns exactly the in-ceiling unheld keys of a chosen capability', () => {
    expect(ungrantedOperationsByCapability(['tickets'], ['manage_tickets:create', 'assign_ticket'], catalog, null)).toEqual({
      tickets: ['manage_tickets:close', 'manage_tickets:merge'],
    });
  });

  it('nothing for unchosen capabilities', () => {
    expect(ungrantedOperationsByCapability(['tickets'], ALL_TICKETS, catalog, null)).toEqual({});
    expect(ungrantedOperationsByCapability([], [], catalog, null)).toEqual({});
  });

  it('nothing outside the ceiling', () => {
    const c = ceiling(['manage_tickets:create', 'manage_tickets:close', 'assign_ticket']);
    expect(ungrantedOperationsByCapability(['tickets'], ['manage_tickets:create'], catalog, c)).toEqual({
      tickets: ['manage_tickets:close', 'assign_ticket'],
    });
  });

  it('a bare tool entry holds every action (isToolAllowlisted semantics)', () => {
    expect(ungrantedOperationsByCapability(['tickets'], ['manage_tickets'], catalog, null)).toEqual({
      tickets: ['assign_ticket'],
    });
  });

  it('ignores flow__ tools and unknown capability ids', () => {
    expect(ungrantedOperationsByCapability(['automations_reports', 'no_such_capability'], [], catalog, null)).toEqual({
      automations_reports: ['run_report'],
    });
  });
});
