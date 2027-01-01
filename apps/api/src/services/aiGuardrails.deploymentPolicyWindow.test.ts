/**
 * #15461: how `manage_software_deployments` classifies the preview of the
 * maintenance windows, and that a deployment into those windows is treated as
 * any other schedule, for a person and for an AI agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAgentGuardrails, checkGuardrails, isReadOnlyResolution, requiredPermissionsForTool, type AgentGuardrailPolicy } from './aiGuardrails';
import { isMfaGatedToolAction } from './aiToolMfaGate';
import { STANDING_INSTRUCTION_VERB_MAP } from './aiToolStandingVerbs';
import { RAW_TEXT_FIELDS_BY_TOOL } from './aiToolOutput';

const TOOL = 'manage_software_deployments';
const EXECUTE = [{ resource: 'devices', action: 'execute' }];
const preview = { action: 'preview_windows', deviceIds: ['dev-1'] };

describe('preview_windows', () => {
  it('is a read with the permission and the second factor of its route', () => {
    const check = checkGuardrails(TOOL, preview);
    expect(check).toMatchObject({ tier: 1, allowed: true, requiresApproval: false });
    expect(isReadOnlyResolution(TOOL, check)).toBe(true);
    expect(requiredPermissionsForTool(TOOL, preview)).toEqual(EXECUTE);
    expect(isMfaGatedToolAction(TOOL, 'preview_windows')).toBe(true);
    expect(STANDING_INSTRUCTION_VERB_MAP[TOOL]).toMatchObject({ byAction: { preview_windows: 'none' } });
  });

  it('host names in its answer are data from devices', () => {
    expect(RAW_TEXT_FIELDS_BY_TOOL[TOOL]!.has('hostname')).toBe(true);
  });
});

describe('create with policy_window', () => {
  beforeEach(() => vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());

  const create = (scheduleType: string) => ({ action: 'create', softwareVersionId: 'v', deviceIds: ['dev-1'], scheduleType });
  const policy = (over: Partial<AgentGuardrailPolicy>): AgentGuardrailPolicy => ({
    enabled: true, mode: 'act', toolAllowlist: [TOOL, `${TOOL}:create`],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] }, deviceSiteId: 'site-a', deviceId: 'dev-1', ...over,
  });

  it('a person needs the approval of every other schedule', () => {
    expect(checkGuardrails(TOOL, create('policy_window'))).toEqual(checkGuardrails(TOOL, create('scheduled')));
    expect(checkGuardrails(TOOL, create('policy_window'))).toMatchObject({ tier: 3, approvalScope: 'supervised' });
  });

  it.each([
    ['act', {}],
    ['shadow', { mode: 'shadow' }],
    ['switched off', { enabled: false }],
    ['the action not allowed', { toolAllowlist: [] }],
    ['no device', { deviceId: null }],
  ] as const)('an agent gets exactly what it gets for a scheduled one: %s', (_label, over) => {
    const scheduled = checkAgentGuardrails(TOOL, create('scheduled'), policy(over as Partial<AgentGuardrailPolicy>));
    expect(checkAgentGuardrails(TOOL, create('policy_window'), policy(over as Partial<AgentGuardrailPolicy>))).toEqual(scheduled);
    // The case found: no schedule runs without the approval of a person.
    expect(scheduled.disposition).not.toBe('allow');
  });

  it('control: in act mode an agent proposes it', () => {
    expect(checkAgentGuardrails(TOOL, create('policy_window'), policy({})).disposition).toBe('propose');
  });
});
