#!/usr/bin/env tsx
/**
 * #12952 — the AI outcome eval: scores the DECISION a prompt + model makes
 * (Wisp proposing a fix, the script reviewer's risk tier, an alert verdict),
 * through the production prompt builders and parsers. Report only. API
 * scripts do not load dotenv.
 *
 * Usage:
 *   DATABASE_URL=postgresql://unused:unused@127.0.0.1:5432/unused ANTHROPIC_API_KEY=… \
 *   pnpm --filter @breeze/api ai:outcome-eval -- [--sets wisp-proposal,script-reviewer,alert-verdict]
 *     [--model <id>] [--cases w-p01,r-h02] [--concurrency 3]
 *     [--out outcome-eval-report.json] [--summary-md outcome-eval-summary.md]
 *
 * Defaults: every set, resolveDefaultModel(), every case. One `--model` runs
 * every set (production routes the reviewer through its own surface
 * assignment; pass that model to compare). See outcomeEval/README.md.
 *
 * CI passes the eval key as AI_TOOL_EVAL_KEY (the same secret as ai:tool-eval).
 * Invalid usage or a missing key exits 2; a crash after the run starts exits 1;
 * scores and per-case model errors never fail the caller (exit 0) — nothing gates on these numbers.
 */
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { closeDb } from '../../../db';
import { resolveDefaultModel } from '../../aiModel';
import { messagesApiWireOptions } from '../../aiModels/modelWireOptions';
import { SCRIPT_REVIEW_MAX_OUTPUT_TOKENS, SCRIPT_REVIEW_TIMEOUT_MS } from '../../scriptProposals/reviewer';
import { buildClaudeSdkChildEnv } from '../../streamingSessionManager';
import { platformLlmConfig } from '../llmConfigResolver';
import { buildOutcomeEvalTools, enableWispToolSurfaceForEval, runAgentOutcomeCase } from '../outcomeEval/agentRunner';
import { buildOutcomeEvalReport, renderOutcomeMarkdown } from '../outcomeEval/report';
import { OUTCOME_SET_CASE_IDS, runOutcomeSets, type OutcomeEvalRunners } from '../outcomeEval/run';
import { OUTCOME_SET_IDS, type OutcomeSetId } from '../outcomeEval/types';

class UsageError extends Error {}

export function parseOutcomeEvalArgs(argv: string[]) {
  const values = new Map<string, string>();
  const flags = new Set(['--sets', '--model', '--cases', '--concurrency', '--out', '--summary-md']);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === '--') continue;
    if (!flags.has(flag)) throw new UsageError(`Unknown option: ${flag}`);
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new UsageError(`Missing value for ${flag}`);
    values.set(flag, value);
  }
  const sets = (values.get('--sets')?.split(',') ?? [...OUTCOME_SET_IDS]) as OutcomeSetId[];
  const unknown = sets.filter((s) => !(OUTCOME_SET_IDS as readonly string[]).includes(s));
  if (unknown.length > 0) throw new UsageError(`--sets must be from: ${OUTCOME_SET_IDS.join(', ')}`);
  const known = new Set(sets.flatMap((s) => OUTCOME_SET_CASE_IDS[s]));
  const caseIds = values.get('--cases')?.split(',');
  if (caseIds?.some((id) => !known.has(id))) throw new UsageError('--cases must name cases of the selected sets');
  const concurrency = Number(values.get('--concurrency') ?? '3');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new UsageError('--concurrency must be a positive integer');
  return {
    sets,
    caseIds: caseIds ? new Set(caseIds) : undefined,
    model: values.get('--model') ?? resolveDefaultModel(),
    concurrency,
    out: values.get('--out') ?? 'outcome-eval-report.json',
    summaryMd: values.get('--summary-md') ?? 'outcome-eval-summary.md',
  };
}

function liveRunners(model: string, env: Record<string, string>, apiKey: string): OutcomeEvalRunners {
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: SCRIPT_REVIEW_TIMEOUT_MS });
  return {
    runAgent: (req) => runAgentOutcomeCase({ profile: req.profile, system: req.system, user: req.user, model, env, respond: req.respond, refs: req.refs }),
    runMessage: async (req) => {
      // The reviewer's production request: no tools, one user turn, its output cap and wire params.
      const message = await client.messages.create({
        model,
        max_tokens: SCRIPT_REVIEW_MAX_OUTPUT_TOKENS,
        system: req.system,
        messages: [{ role: 'user', content: req.user }],
        ...messagesApiWireOptions(model, SCRIPT_REVIEW_MAX_OUTPUT_TOKENS),
      } as Anthropic.MessageCreateParamsNonStreaming);
      const text = message.content.find((b) => b.type === 'text');
      return { stopReason: message.stop_reason, text: text?.type === 'text' ? text.text : undefined };
    },
    toolsFingerprint: (profile, refs) => buildOutcomeEvalTools(profile, () => '', refs).fingerprint,
  };
}

/** The eval's key: a local ANTHROPIC_API_KEY, else CI's AI_TOOL_EVAL_KEY. */
export function resolveEvalKey(env: Record<string, string | undefined>): string | undefined {
  return env.ANTHROPIC_API_KEY?.trim() || env.AI_TOOL_EVAL_KEY?.trim() || undefined;
}

/**
 * Exported so the CLI can be tested without a model or exiting Vitest.
 * Exit 2: bad usage or no key (nothing ran). Exit 1: the eval crashed after
 * it started; a summary saying so is still written. Exit 0: a report was
 * written, whatever its scores.
 */
export async function runCli(argv = process.argv.slice(2), runners?: OutcomeEvalRunners): Promise<number> {
  let summaryMd: string | undefined;
  try {
    const args = parseOutcomeEvalArgs(argv);
    summaryMd = args.summaryMd;
    if (!runners) {
      const apiKey = resolveEvalKey(process.env);
      if (!apiKey) throw new UsageError('ANTHROPIC_API_KEY (or AI_TOOL_EVAL_KEY) is required');
      // The SDK child reads the platform key from ANTHROPIC_API_KEY.
      process.env.ANTHROPIC_API_KEY = apiKey;
      enableWispToolSurfaceForEval();
      runners = liveRunners(args.model, buildClaudeSdkChildEnv(platformLlmConfig()), apiKey);
    }
    const runs = await runOutcomeSets({ sets: args.sets, caseIds: args.caseIds, model: args.model, concurrency: args.concurrency, runners });
    const report = buildOutcomeEvalReport(new Date().toISOString(), runs);
    const markdown = renderOutcomeMarkdown(report);
    await writeFile(args.out, JSON.stringify(report, null, 2) + '\n');
    await writeFile(args.summaryMd, markdown);
    console.log(markdown);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    if (error instanceof UsageError) return 2;
    if (summaryMd) {
      await writeFile(summaryMd, `# AI outcome eval (report only)\n\n**The eval run crashed:** ${message}\n`)
        .catch((writeError: unknown) => console.error(`could not write ${summaryMd}: ${String(writeError)}`));
    }
    return 1;
  } finally {
    await closeDb().catch((error: unknown) => console.error(`closeDb failed: ${String(error)}`));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().then((code) => process.exit(code)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
