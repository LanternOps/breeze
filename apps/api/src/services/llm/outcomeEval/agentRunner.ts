/**
 * #12952 — runs one agent-profile outcome case (a Wisp assessment, an alert
 * verdict) against a live model. Only the CLI calls `runAgentOutcomeCase`;
 * unit tests cover `buildOutcomeEvalTools`, which needs no model.
 *
 * Mirrors what `runLoop.driveSdkLoop` gives the model for the profile:
 *   - the tool list is production's: `breezeServerTools` with the profile's
 *     `onlyTools` and its outcome tools (`buildOutcomeSdkTools`) as extras,
 *     exposed under `resolveRunToolExposure`'s names;
 *   - the turn cap is the profile's (`resolveRunProfileLimits`);
 *   - the server is arg-checked and the unknown-argument hook is installed;
 *   - `tools: []`, `persistSession: false`, `settingSources: []` and
 *     `SDK_PERMISSION_MODE`.
 * Every READ tool's handler is replaced by the case's fixture responder, so
 * nothing touches a database or a device. Outcome tools keep their
 * production handlers, which only validate and record.
 *
 * Not mirrored, on purpose: the connection layer (`sdkModelOptions`: no
 * fallback model, thinking or effort beyond `agentSdkWireOptions`; no
 * gateway options; no hop failover), the run's budget cap (a timeout here
 * instead), and the system-prompt provenance wrapper (`renderSystemPrompt`),
 * so a prompt-variant canary is not measured. The eval scores one model's
 * decision on the base prompt.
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

/** The result subtypes that mean the model finished: it answered, or it used every turn it was given. */
const COMPLETED_RESULT_SUBTYPES = new Set(['success', 'error_max_turns']);
const STDERR_TAIL_LINES = 5;

/**
 * How a live run ended, as an observation. Only a `success` or max-turns
 * result is a completed run (a max-turns result can be followed by the
 * transport rejecting, as in runSurface.ts). Any other result, a throw, a
 * timeout or a stream with no result is a run error carrying what is known.
 */
export function agentRunEnd(end: {
  toolUses: AgentRunObservation['toolUses'];
  result: { subtype: string } | null;
  thrown?: unknown;
  timedOutAfterMs?: number;
  stderrTail?: readonly string[];
}): AgentRunObservation {
  if (end.result && COMPLETED_RESULT_SUBTYPES.has(end.result.subtype)) return { toolUses: end.toolUses, completed: true };
  const parts: string[] = [];
  if (end.timedOutAfterMs !== undefined) parts.push(`timed out after ${Math.round(end.timedOutAfterMs / 1000)}s`);
  if (end.result) parts.push(`result ${end.result.subtype || '(no subtype)'}`);
  if (end.thrown !== undefined) parts.push(end.thrown instanceof Error ? end.thrown.message : String(end.thrown));
  if (parts.length === 0) parts.push('the run ended without a result message');
  if (end.stderrTail && end.stderrTail.length > 0) parts.push(`stderr: ${end.stderrTail.join(' | ')}`);
  return { toolUses: end.toolUses, completed: false, error: parts.join('; ') };
}

/** One live run. Never throws: a failure is an observation with `error` set. */
export async function runAgentOutcomeCase(opts: AgentOutcomeRunOptions): Promise<AgentRunObservation> {
  const built = buildOutcomeEvalTools(opts.profile, opts.respond, opts.refs);
  const server = createArgCheckedSdkMcpServer({ name: 'breeze', version: '1.0.0', tools: built.tools });
  const observer = createStreamObserver();
  const stderrTail: string[] = [];
  const abort = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 300_000;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs);
  timer.unref();
  const ended = (thrown?: unknown) => {
    const observation = observer.finish();
    return agentRunEnd({ toolUses: observation.toolUses, result: observation.result, thrown,
      timedOutAfterMs: timedOut ? timeoutMs : undefined, stderrTail });
  };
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
        stderr: (data: string) => {
          observer.onStderr(data);
          for (const line of data.split('\n')) {
            if (line.trim() === '') continue;
            stderrTail.push(line.trim().slice(0, 300));
            if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
          }
        },
        permissionMode: SDK_PERMISSION_MODE,
      },
    });
    for await (const message of session) observer.onMessage(message);
    return ended();
  } catch (error) {
    return ended(error);
  } finally {
    clearTimeout(timer);
  }
}
