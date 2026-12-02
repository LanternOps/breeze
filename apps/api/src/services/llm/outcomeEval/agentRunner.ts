/**
 * #12952 — runs one agent-profile outcome case (a Wisp assessment, an alert
 * verdict) against a live model. Only the CLI calls `runAgentOutcomeCase`;
 * unit tests cover `buildOutcomeEvalTools`, which needs no model.
 *
 * Mirrors `runLoop.driveSdkLoop` for the profile:
 *   - the tool list is production's: `breezeServerTools` with the profile's
 *     `onlyTools` and its outcome tools (`buildOutcomeSdkTools`) as extras,
 *     exposed under `resolveRunToolExposure`'s names;
 *   - the turn cap is the profile's (`resolveRunProfileLimits`);
 *   - the server is arg-checked and the unknown-argument hook is installed.
 * The one difference: every READ tool's handler is replaced by the case's
 * fixture responder, so nothing touches a database or a device. Outcome
 * tools keep their production handlers, which only validate and record.
 */
import { createHash } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AI_AGENT_LIMIT_DEFAULTS } from '@breeze/shared';
import { breezeServerTools } from '../../aiAgentSdkTools';
import { createArgCheckedSdkMcpServer, unknownToolArgsHooks } from '../../aiSdkToolArgGuard';
import { agentSdkWireOptions } from '../../aiModels/modelWireOptions';
import { buildOutcomeSdkTools, outcomeToolsForRun, type AssessmentToolRefs, type SdkTool } from '../../aiAgents/outcomeTools';
import { resolveRunProfileLimits, resolveRunToolExposure } from '../../aiAgents/runLoop';
import { SDK_CHILD_HOST_CONTEXT_GUARDS, SDK_PERMISSION_MODE } from '../sdkChildEnvGuards';
import { createStreamObserver } from '../toolCapture/streamObserver';
import type { AgentRunObservation } from './types';

export type OutcomeAgentProfile = 'assessment' | 'verdict';
export type ToolResponder = (tool: string, input: Record<string, unknown>) => string;

const denyAuth = () => { throw new Error('outcome-eval: read tools answer from fixtures; no handler may ask for auth'); };

/**
 * The flags that make Wisp's tools (`recall`) part of the registry. An
 * assessment only runs in production with them on, so the eval process turns
 * them on for itself; it never writes anything they would otherwise gate.
 */
export function enableWispToolSurfaceForEval(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of ['IS_HOSTED', 'BREEZE_AI_AGENTS_ENABLED', 'BREEZE_WISP_ENABLED']) env[key] ??= 'true';
}

export interface OutcomeEvalTools {
  tools: SdkTool[];
  allowedTools: string[];
  maxTurns: number;
  /** sha256 over the registered names, descriptions and input schemas; the first 16 hex. */
  fingerprint: string;
}

export function buildOutcomeEvalTools(
  profile: OutcomeAgentProfile,
  respond: ToolResponder,
  refs: { assessment?: AssessmentToolRefs } = {},
): OutcomeEvalTools {
  const run = { profile };
  const { exposedNames, onlyTools } = resolveRunToolExposure(run, []);
  const outcomeTools = buildOutcomeSdkTools(outcomeToolsForRun(run), refs);
  const outcomeNames = new Set(outcomeTools.map((t) => t.name));
  const production = breezeServerTools(denyAuth, undefined, undefined, undefined, outcomeTools,
    onlyTools ? { onlyTools } : undefined);
  const tools = production.map((t): SdkTool => (outcomeNames.has(t.name) ? t : {
    ...t,
    handler: async (input: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: respond(t.name, input ?? {}) }] }),
  }));
  const hash = createHash('sha256');
  for (const t of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(JSON.stringify([t.name, t.description, t.inputSchema]));
  }
  return {
    tools,
    allowedTools: [...new Set(exposedNames)],
    maxTurns: Math.max(1, resolveRunProfileLimits(run, AI_AGENT_LIMIT_DEFAULTS).maxTurnsPerRun),
    fingerprint: hash.digest('hex').slice(0, 16),
  };
}

export interface AgentOutcomeRunOptions {
  profile: OutcomeAgentProfile;
  system: string;
  user: string;
  model: string;
  env: Record<string, string>;
  respond: ToolResponder;
  refs?: { assessment?: AssessmentToolRefs };
  timeoutMs?: number;
}

/** One live run. Never throws: a failure is an observation with `error` set. */
export async function runAgentOutcomeCase(opts: AgentOutcomeRunOptions): Promise<AgentRunObservation> {
  const built = buildOutcomeEvalTools(opts.profile, opts.respond, opts.refs);
  const server = createArgCheckedSdkMcpServer({ name: 'breeze', version: '1.0.0', tools: built.tools });
  const observer = createStreamObserver();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs ?? 300_000);
  timer.unref();
  try {
    const session = query({
      prompt: opts.user,
      options: {
        systemPrompt: opts.system,
        model: opts.model,
        ...agentSdkWireOptions(opts.model),
        maxTurns: built.maxTurns,
        tools: [],
        allowedTools: built.allowedTools,
        mcpServers: { breeze: server },
        hooks: unknownToolArgsHooks({ breeze: server }),
        abortController: abort,
        env: { ...opts.env, ...SDK_CHILD_HOST_CONTEXT_GUARDS },
        persistSession: false,
        settingSources: [],
        stderr: (data: string) => observer.onStderr(data),
        permissionMode: SDK_PERMISSION_MODE,
      },
    });
    for await (const message of session) observer.onMessage(message);
    const observation = observer.finish();
    return { toolUses: observation.toolUses, completed: observation.result !== null };
  } catch (error) {
    const observation = observer.finish();
    // A non-success result (max turns) arrives before the transport rejects:
    // that is a completed run, as in runSurface.ts.
    if (observation.result) return { toolUses: observation.toolUses, completed: true };
    return { toolUses: observation.toolUses, completed: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}
