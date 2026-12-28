import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTION_REVIEW_MAX_OUTPUT_TOKENS, ACTION_REVIEW_TIMEOUT_MS } from '../../aiActionReview/review';
import { SCRIPT_REVIEW_MAX_OUTPUT_TOKENS } from '../../scriptProposals/reviewer';
import { createActionReviewMessageRunner, createReviewerMessageRunner } from './messageRunner';

const h = vi.hoisted(() => ({ create: vi.fn(), client: vi.fn() }));
vi.mock('../../aiModels/connectionFactory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../aiModels/connectionFactory')>()),
  createAnthropicClient: h.client,
}));

beforeEach(() => {
  vi.clearAllMocks();
  h.client.mockReturnValue({ messages: { create: h.create } });
  h.create.mockResolvedValue({
    stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: null },
  });
});

describe('the live message runners', () => {
  it('the action reviewer call has the production limits and reads the text as production does', async () => {
    const run = createActionReviewMessageRunner('key', 'claude-haiku-4-5');
    expect(await run({ system: 's', user: 'u' })).toEqual({
      stopReason: 'end_turn', text: '{"a":1}', call: { latencyMs: expect.any(Number), inputTokens: 105, outputTokens: 20 },
    });
    expect(h.client).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'key', timeout: ACTION_REVIEW_TIMEOUT_MS, maxRetries: 0 }));
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-haiku-4-5', max_tokens: ACTION_REVIEW_MAX_OUTPUT_TOKENS, system: 's', messages: [{ role: 'user', content: 'u' }],
    }));
  });

  it('the script reviewer call keeps its own limits and its first text block', async () => {
    expect(await createReviewerMessageRunner('key', 'claude-haiku-4-5')({ system: 's', user: 'u' })).toMatchObject({ text: '{"a":' });
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ max_tokens: SCRIPT_REVIEW_MAX_OUTPUT_TOKENS }));
  });
});
