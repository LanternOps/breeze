/**
 * #12952 — the live one-shot calls of the outcome eval: each reviewer's
 * production request shape (no tools, one user turn, its output cap, its
 * timeout and the model's wire params) against the public API with the eval
 * key. Only the CLI creates a runner.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { ACTION_REVIEW_MAX_OUTPUT_TOKENS, ACTION_REVIEW_TIMEOUT_MS } from '../../aiActionReview/review';
import { createAnthropicClient } from '../../aiModels/connectionFactory';
import { messagesApiWireOptions } from '../../aiModels/modelWireOptions';
import { SCRIPT_REVIEW_MAX_OUTPUT_TOKENS, SCRIPT_REVIEW_TIMEOUT_MS } from '../../scriptProposals/reviewer';
import type { MessageObservation } from './types';

type MessageRunner = (req: { system: string; user: string }) => Promise<MessageObservation>;

function createMessageRunner(apiKey: string, model: string, limits: { maxTokens: number; timeoutMs: number },
  readText: (texts: string[]) => string | undefined): MessageRunner {
  const client = createAnthropicClient({ apiKey, target: { kind: 'anthropic' }, timeout: limits.timeoutMs, maxRetries: 0 });
  return async (req) => {
    const params = {
      model,
      max_tokens: limits.maxTokens,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
      ...messagesApiWireOptions(model, limits.maxTokens),
    } as Anthropic.MessageCreateParamsNonStreaming;
    const startedAt = performance.now();
    const message = await client.messages.create(params);
    const latencyMs = Math.round(performance.now() - startedAt);
    const { usage } = message;
    return {
      stopReason: message.stop_reason,
      text: readText(message.content.flatMap((b) => (b.type === 'text' ? [b.text] : []))),
      call: {
        latencyMs,
        inputTokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      },
    };
  };
}

export function createReviewerMessageRunner(apiKey: string, model: string): MessageRunner {
  return createMessageRunner(apiKey, model, { maxTokens: SCRIPT_REVIEW_MAX_OUTPUT_TOKENS, timeoutMs: SCRIPT_REVIEW_TIMEOUT_MS }, (texts) => texts[0]);
}

export function createActionReviewMessageRunner(apiKey: string, model: string): MessageRunner {
  return createMessageRunner(apiKey, model, { maxTokens: ACTION_REVIEW_MAX_OUTPUT_TOKENS, timeoutMs: ACTION_REVIEW_TIMEOUT_MS }, (texts) => texts.join(''));
}
