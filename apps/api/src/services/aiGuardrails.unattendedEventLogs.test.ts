/**
 * The second consent under unattended reads (named event logs) at the approval
 * gate. NOTE: no vi.mock — needs the REAL aiTools registry for base tiers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAgentGuardrails, checkGuardrails, type AgentGuardrailPolicy, type GuardrailContext } from './aiGuardrails';
import { chatGuardrailContext } from './aiChatGuardrailContext';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const FILTER = '*[System[Level=2]]';
const BOTH: GuardrailContext = { chatSession: true, wispUnattendedReads: true, wispUnattendedEventLogs: true };
const command = (payload: Record<string, unknown>) => ({ deviceId: DEVICE, commandType: 'event_logs_query', payload });
const COVERED: [string, string, Record<string, unknown>][] = [
  ['Application', 'execute_command', command({ logName: 'Application' })],
  ['Application with a filter', 'execute_command', command({ logName: 'Application', query: FILTER })],
  ['System with a filter', 'execute_command', command({ logName: 'System', query: FILTER })],
  ['Windows Hello', 'browse_device_event_log', { action: 'query', deviceId: DEVICE, logName: 'Microsoft-Windows-HelloForBusiness/Operational' }],
  ['one Hyper-V event', 'browse_device_event_log', { action: 'get_event', deviceId: DEVICE, logName: 'Microsoft-Windows-Hyper-V-VMMS-Admin', recordId: 4 }],
];

describe('checkGuardrails — named event logs', () => {
  it.each(COVERED)('%s runs with no card, as Tier 2 with an audit row', (_label, tool, input) => {
    const check = checkGuardrails(tool, input, BOTH);
    expect(check).toMatchObject({ tier: 2, allowed: true, requiresApproval: false, wispUnattendedRead: { kind: 'event_log_query', tool } });
    expect(check.readOnly).toBeUndefined();
  });

  it.each(COVERED)('%s still asks unless every flag is set', (_label, tool, input) => {
    const contexts: (GuardrailContext | undefined)[] = [
      undefined,
      { chatSession: true },
      { chatSession: true, wispUnattendedReads: true },
      { chatSession: true, wispUnattendedEventLogs: true },
      { wispUnattendedReads: true, wispUnattendedEventLogs: true },
    ];
    for (const context of contexts) {
      expect(checkGuardrails(tool, input, context)).toMatchObject({ tier: 3, requiresApproval: true });
    }
  });

  it('a plain System search stays the read-only read it was, not an unattended one', () => {
    const check = checkGuardrails('execute_command', command({ logName: 'System', level: 'error' }), BOTH);
    expect(check).toMatchObject({ tier: 2, readOnly: true, pinnedEventLogsQuery: { payload: { logName: 'System', level: 'error' } } });
    expect(check.wispUnattendedRead).toBeUndefined();
  });

  it.each([
    ['PowerShell', 'execute_command', command({ logName: 'Microsoft-Windows-PowerShell/Operational' })],
    ['PowerShell, browse', 'browse_device_event_log', { action: 'query', deviceId: DEVICE, logName: 'Microsoft-Windows-PowerShell/Operational' }],
    ['Security, browse', 'browse_device_event_log', { action: 'query', deviceId: DEVICE, logName: 'Security' }],
    ['a file', 'execute_command', { deviceId: DEVICE, commandType: 'file_read', payload: { path: 'C:\\a.txt' } }],
  ])('%s keeps its approval with every flag set', (_label, tool, input) => {
    expect(checkGuardrails(tool, input, BOTH)).toMatchObject({ tier: 3, requiresApproval: true });
  });
});

describe('checkAgentGuardrails never honors the flag', () => {
  beforeEach(() => { vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const policy = {
    enabled: true, mode: 'shadow', toolAllowlist: ['execute_command', 'browse_device_event_log'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] }, deviceSiteId: null, deviceId: DEVICE,
  } as unknown as AgentGuardrailPolicy;

  it.each(COVERED)('%s', (_label, tool, input) => {
    const check = checkAgentGuardrails(tool, input, policy, BOTH);
    expect(check.tier).toBe(3);
    expect(check.disposition).not.toBe('allow');
  });
});

describe('chatGuardrailContext', () => {
  const human = { auth: { principal: { kind: 'user_session' } } } as never;
  it('sets the flag only beside the switch, and only for a person in a chat', () => {
    expect(chatGuardrailContext(human, undefined, { unattendedReads: true, unattendedEventLogs: true })).toEqual(BOTH);
    expect(chatGuardrailContext(human, undefined, { unattendedReads: true })).toEqual({ chatSession: true, wispUnattendedReads: true });
    expect(chatGuardrailContext(human, undefined, { unattendedEventLogs: true })).toEqual({ chatSession: true });
    const helper = { auth: { principal: { kind: 'user_session' }, helperDeviceId: DEVICE } } as never;
    expect(chatGuardrailContext(helper, undefined, { unattendedReads: true, unattendedEventLogs: true })).toBeUndefined();
  });
});
