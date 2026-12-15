/**
 * #12952 — the script reviewer's live call for the outcome eval: the
 * reviewer's production request shape (no tools, one user turn, its output
 * cap and the model's wire params) against the public API with the eval key.
 * Only the CLI calls `createReviewerMessageRunner`.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { createAnthropicClient } from '../../aiModels/connectionFactory';
import { messagesApiWireOptions } from '../../aiModels/modelWireOptions';
import { SCRIPT_REVIEW_MAX_OUTPUT_TOKENS, SCRIPT_REVIEW_TIMEOUT_MS } from '../../scriptProposals/reviewer';
import type { MessageObservation } from './types';

export function createReviewerMessageRunner(apiKey: string, model: string):
  (req: { system: string; user: string }) => Promise<MessageObservation> {
  const client = createAnthropicClient({ apiKey, target: { kind: 'anthropic' }, timeout: SCRIPT_REVIEW_TIMEOUT_MS, maxRetries: 0 });
  return async (req) => {
    const params = {
      model,
      max_tokens: SCRIPT_REVIEW_MAX_OUTPUT_TOKENS,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
      ...messagesApiWireOptions(model, SCRIPT_REVIEW_MAX_OUTPUT_TOKENS),
    } as Anthropic.MessageCreateParamsNonStreaming;
    const message = await client.messages.create(params);
    const text = message.content.find((b) => b.type === 'text');
    return { stopReason: message.stop_reason, text: text?.type === 'text' ? text.text : undefined };
  };
}
