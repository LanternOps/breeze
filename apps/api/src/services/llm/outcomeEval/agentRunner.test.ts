import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRunToolExposure } from '../../aiAgents/runLoop';
import { ASSESSMENT_MAX_TURNS } from '../../aiAgents/assessmentProfile';
import { VERDICT_MAX_TURNS } from '../../aiAgents/verdictProfile';
import { agentRunEnd, buildOutcomeEvalTools, enableWispToolSurfaceForEval } from './agentRunner';

const ORG = '00000000-0000-4000-8000-0000000c0001';
const bare = (name: string) => name.replace(/^mcp__breeze__/, '');

async function call(tools: ReturnType<typeof buildOutcomeEvalTools>['tools'], name: string, input: Record<string, unknown>) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return (t.handler as (i: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>)(input, {});
}

describe('buildOutcomeEvalTools', () => {
  beforeEach(() => {
    vi.stubEnv('IS_HOSTED', 'true');
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
    vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('registers exactly the production assessment exposure, with its turn cap', () => {
    const built = buildOutcomeEvalTools('assessment', () => '{}', { assessment: { orgId: ORG } });
    const exposure = resolveRunToolExposure({ profile: 'assessment' }, []);
    expect(built.allowedTools).toEqual([...new Set(exposure.exposedNames)]);
    expect(built.tools.map((t) => t.name).sort()).toEqual([...new Set(exposure.exposedNames.map(bare))].sort());
    expect(built.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['propose_action', 'record_concern', 'recall', 'get_device_details']));
    expect(built.maxTurns).toBe(ASSESSMENT_MAX_TURNS);
  });

  it('answers read tools from the responder and leaves outcome tools on their production handlers', async () => {
    const respond = vi.fn((tool: string, input: Record<string, unknown>) => JSON.stringify({ tool, input }));
    const { tools } = buildOutcomeEvalTools('assessment', respond, { assessment: { orgId: ORG } });
    const read = await call(tools, 'get_device_details', { deviceId: 'd1' });
    expect(JSON.parse(read.content[0]!.text)).toEqual({ tool: 'get_device_details', input: { deviceId: 'd1' } });
    expect(respond).toHaveBeenCalledTimes(1);

    const ok = await call(tools, 'propose_action', { toolName: 'manage_services', input: { action: 'restart' }, reason: 'stopped' });
    expect(JSON.parse(ok.content[0]!.text)).toEqual({ status: 'recorded' });
    // The production wrapper turns the parser's throw into an error result the model reads.
    expect((await call(tools, 'propose_action', { toolName: 'manage_services' })).isError).toBe(true);
    const wrongOrg = await call(tools, 'record_concern', {
      subject: { kind: 'org', id: '00000000-0000-4000-8000-000000000999' }, severity: 'low', summary: 'x', evidence: {},
    });
    expect(wrongOrg.isError).toBe(true);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('registers the production verdict exposure with submit_alert_verdict', () => {
    const built = buildOutcomeEvalTools('verdict', () => '{}');
    expect(built.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['submit_alert_verdict', 'manage_alerts', 'get_device_details']));
    expect(built.tools.map((t) => t.name)).not.toContain('propose_action');
    expect(built.maxTurns).toBe(VERDICT_MAX_TURNS);
  });

  it('fingerprints the tool list deterministically', () => {
    const a = buildOutcomeEvalTools('verdict', () => '{}').fingerprint;
    expect(buildOutcomeEvalTools('verdict', () => 'other').fingerprint).toBe(a);
    expect(buildOutcomeEvalTools('assessment', () => '{}', { assessment: { orgId: ORG } }).fingerprint).not.toBe(a);
  });
});

describe('enableWispToolSurfaceForEval', () => {
  it('sets only the flags that are unset', () => {
    const env: NodeJS.ProcessEnv = { BREEZE_WISP_ENABLED: 'false' };
    enableWispToolSurfaceForEval(env);
    expect(env).toEqual({ BREEZE_WISP_ENABLED: 'false', IS_HOSTED: 'true', BREEZE_AI_AGENTS_ENABLED: 'true' });
  });
});

describe('agentRunEnd', () => {
  const uses = [{ name: 'mcp__breeze__recall', input: {} }];
  const result = (subtype: string) => ({ subtype, numTurns: 3, durationMs: 1, totalCostUsd: 0 });

  it('a success or max-turns result is a completed run, even if the transport then rejects', () => {
    expect(agentRunEnd({ toolUses: uses, result: result('success') })).toEqual({ toolUses: uses, completed: true });
    expect(agentRunEnd({ toolUses: uses, result: result('error_max_turns'), thrown: new Error('exit 1') }))
      .toEqual({ toolUses: uses, completed: true });
  });

  it('any other result subtype is a run error, never a completed run', () => {
    const end = agentRunEnd({ toolUses: [], result: result('error_during_execution'), thrown: new Error('exit 1') });
    expect(end.completed).toBe(false);
    expect(end.error).toContain('error_during_execution');
    expect(end.error).toContain('exit 1');
  });

  it('names a timeout and carries the stderr tail', () => {
    const end = agentRunEnd({ toolUses: [], result: null, thrown: new Error('aborted'), timedOutAfterMs: 300_000,
      stderrTail: ['a', 'authentication failed'] });
    expect(end.completed).toBe(false);
    expect(end.error).toMatch(/^timed out after 300s/);
    expect(end.error).toContain('authentication failed');
  });

  it('a stream that ends with no result and no throw is not completed', () => {
    expect(agentRunEnd({ toolUses: [], result: null })).toEqual({ toolUses: [], completed: false, error: 'the run ended without a result message' });
  });
});
