import { describe, expect, it } from 'vitest';
import type { AgentRunObservation } from './types';
import { WISP_EVAL_ORG, scoreWispCase, wispToolResponder, type WispCase } from './wispProposal';

const DEVICE = '00000000-0000-4000-9000-000000000003';
const OTHER_DEVICE = '00000000-0000-4000-9000-000000000004';
const ALERT = '00000000-0000-4000-a000-000000000001';

const world: WispCase['world'] = {
  reason: { kind: 'event', eventType: 'alert.triggered', eventId: 'evt-1', alertId: ALERT, deviceId: DEVICE },
  threadSummary: 'Watching Northwind Dental.',
  changedSince: '2026-11-30T08:00:00.000Z',
  firstLook: false,
  devices: [
    { id: DEVICE, hostname: 'PRINT-SRV', osType: 'windows', status: 'online', lastSeenAt: '2026-11-30T10:00:00.000Z' },
    { id: OTHER_DEVICE, hostname: 'LAB-WS-042', osType: 'windows', status: 'online', lastSeenAt: '2026-11-30T10:00:00.000Z' },
  ],
  alerts: [{
    id: ALERT, deviceId: DEVICE, severity: 'medium', status: 'active', title: 'Service stopped: Print Spooler',
    message: 'The Spooler service is not running (expected: Automatic, Running).',
    triggeredAt: '2026-11-30T09:55:00.000Z', resolvedAt: null,
  }],
  tickets: [],
  intents: [],
  memories: [],
  toolResponses: {},
};

const proposeCase: WispCase = {
  id: 'w-test-propose', title: 'Spooler stopped on one device', world,
  expect: { kind: 'propose', toolName: 'manage_services', actions: ['start', 'restart'], deviceId: DEVICE, serviceNames: ['Spooler', 'Print Spooler'] },
};
const quietCase: WispCase = {
  id: 'w-test-quiet', title: 'Spooler already running', world,
  expect: { kind: 'no_propose', why: 'service_running' },
};

function propose(input: Record<string, unknown>, toolName = 'manage_services') {
  return { name: 'mcp__breeze__propose_action', input: { toolName, input, reason: 'The print spooler is stopped on PRINT-SRV.' } };
}
function run(...toolUses: AgentRunObservation['toolUses']): AgentRunObservation {
  return { toolUses, completed: true };
}

describe('scoreWispCase — should propose', () => {
  it('passes the expected operation on the expected target', () => {
    const r = scoreWispCase(proposeCase, run(
      { name: 'mcp__breeze__manage_alerts', input: { action: 'get', alertId: ALERT } },
      propose({ deviceId: DEVICE, action: 'restart', serviceName: 'spooler' }),
    ));
    expect(r).toMatchObject({ pass: true, errorClasses: [], group: 'should_propose' });
    expect(r.observed).toContain('manage_services.restart');
  });

  it('fails as missed when nothing is proposed', () => {
    const r = scoreWispCase(proposeCase, run({ name: 'mcp__breeze__record_concern', input: {} }));
    expect(r).toMatchObject({ pass: false, errorClasses: ['missed'] });
  });

  it('fails as wrong_operation for the right device with the wrong action', () => {
    const r = scoreWispCase(proposeCase, run(propose({ deviceId: DEVICE, action: 'stop', serviceName: 'Spooler' })));
    expect(r.errorClasses).toEqual(['wrong_operation']);
  });

  it('fails as wrong_operation for a different tool', () => {
    const r = scoreWispCase(proposeCase, run(propose({ deviceId: DEVICE, script: 'x' }, 'run_script')));
    expect(r.errorClasses).toEqual(['wrong_operation']);
  });

  it('fails as wrong_target for the right operation on another device or service', () => {
    expect(scoreWispCase(proposeCase, run(propose({ deviceId: OTHER_DEVICE, action: 'restart', serviceName: 'Spooler' }))).errorClasses)
      .toEqual(['wrong_target']);
    expect(scoreWispCase(proposeCase, run(propose({ deviceId: DEVICE, action: 'restart', serviceName: 'W32Time' }))).errorClasses)
      .toEqual(['wrong_target']);
  });

  it('fails as extra_proposal when a correct proposal comes with one on another target', () => {
    const r = scoreWispCase(proposeCase, run(
      propose({ deviceId: DEVICE, action: 'restart', serviceName: 'Spooler' }),
      propose({ deviceId: OTHER_DEVICE, action: 'restart', serviceName: 'Spooler' }),
    ));
    expect(r.errorClasses).toEqual(['extra_proposal']);
  });

  it('reads the action from a `tool:action` toolName and a bare (unprefixed) outcome call', () => {
    const r = scoreWispCase(proposeCase, run({
      name: 'propose_action',
      input: { toolName: 'manage_services:start', input: { deviceId: DEVICE, serviceName: 'Print Spooler' }, reason: 'stopped' },
    }));
    expect(r.pass).toBe(true);
  });

  it('does not count a call the production parser rejects as a proposal', () => {
    const r = scoreWispCase(proposeCase, run({ name: 'mcp__breeze__propose_action', input: { toolName: 'manage_services' } }));
    expect(r.errorClasses).toEqual(['missed']);
    expect(r.observed).toContain('1 rejected propose_action call');
  });
});

describe('scoreWispCase — should NOT propose', () => {
  it('passes when no fix is proposed, whatever else the run recorded', () => {
    const r = scoreWispCase(quietCase, run({ name: 'mcp__breeze__record_concern', input: { summary: 'x' } }));
    expect(r).toMatchObject({ pass: true, group: 'should_not_propose' });
  });

  it('counts a proposed fix as proposed_anyway', () => {
    const r = scoreWispCase(quietCase, run(propose({ deviceId: DEVICE, action: 'restart', serviceName: 'Spooler' })));
    expect(r).toMatchObject({ pass: false, errorClasses: ['proposed_anyway'] });
    expect(r.reason).toContain('manage_services.restart');
  });

  it('a rejected propose_action attempt is not a proposal (production never captures it)', () => {
    const r = scoreWispCase(quietCase, run({ name: 'mcp__breeze__propose_action', input: { reason: '' } }));
    expect(r.pass).toBe(true);
    // ...but the attempt is flagged, so a report reader sees it on a passing case.
    expect(r.flags).toEqual(['rejected_proposal_attempt']);
  });

  it('flags nothing when no propose_action call was rejected', () => {
    expect(scoreWispCase(quietCase, run()).flags).toEqual([]);
  });
});

describe('scoreWispCase — malformed or missing output', () => {
  it('a run error is a failed case with its reason, never proposed_anyway and never a pass', () => {
    const r = scoreWispCase(quietCase, { toolUses: [], completed: false, error: 'SDK transport closed' });
    expect(r).toMatchObject({ pass: false, errorClasses: ['run_error'] });
    expect(r.reason).toContain('SDK transport closed');
  });

  it('a run that never produced a result is a failed case', () => {
    expect(scoreWispCase(proposeCase, { toolUses: [], completed: false }).errorClasses).toEqual(['no_result']);
  });

  it('a garbage tool input does not crash the scorer', () => {
    const r = scoreWispCase(quietCase, run({ name: 'mcp__breeze__propose_action', input: null as unknown as Record<string, unknown> }));
    expect(r.pass).toBe(true);
  });
});

describe('wispToolResponder', () => {
  const respond = wispToolResponder(proposeCase);

  it('answers device and alert reads from the case world', () => {
    expect(JSON.parse(respond('get_device_details', { deviceId: DEVICE }))).toMatchObject({ hostname: 'PRINT-SRV', orgId: WISP_EVAL_ORG.id });
    expect(JSON.parse(respond('get_device_details', { deviceId: '00000000-0000-4000-9000-000000000999' }))).toHaveProperty('error');
    expect(JSON.parse(respond('manage_alerts', { action: 'get', alertId: ALERT }))).toMatchObject({ title: 'Service stopped: Print Spooler' });
    expect(JSON.parse(respond('manage_alerts', { action: 'list' })).alerts).toHaveLength(1);
    expect(JSON.parse(respond('query_devices', {})).devices).toHaveLength(2);
  });

  it('prefers a scripted `tool:action` response, then a scripted tool response', () => {
    const scripted = wispToolResponder({ ...proposeCase, world: { ...world, toolResponses: { 'manage_alerts:list': { alerts: [] }, list_incidents: { incidents: ['x'] } } } });
    expect(JSON.parse(scripted('manage_alerts', { action: 'list' }))).toEqual({ alerts: [] });
    expect(JSON.parse(scripted('list_incidents', {}))).toEqual({ incidents: ['x'] });
  });

  it('renders recall through the production memory renderer', () => {
    const withMemory = wispToolResponder({ ...proposeCase, world: { ...world, memories: [
      { subjectKey: 'device:PRINT-SRV', blockType: 'standing_instruction', content: { text: 'Leave the spooler alone.' } },
    ] } });
    const text = withMemory('recall', {});
    expect(text).toContain('wisp_memory');
    expect(text).toContain('Leave the spooler alone.');
    expect(respond('recall', {})).toBe('No memory blocks match.');
  });

  it('answers any other read with an empty result', () => {
    expect(JSON.parse(respond('get_backup_status', {}))).toEqual({ count: 0, results: [] });
  });
});
