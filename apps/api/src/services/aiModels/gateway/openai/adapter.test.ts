import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../llm/llmEgressRecorder', () => ({ recordLlmEgressEvent: () => {} }));
const { recordObservedMock, clearDisprovenMock } = vi.hoisted(() => ({ recordObservedMock: vi.fn(), clearDisprovenMock: vi.fn() }));
vi.mock('../../contextWindowObservation', () => ({ recordObservedContextWindow: recordObservedMock, clearDisprovenContextWindow: clearDisprovenMock }));

// The persisted limit field, standing in for the offering row every process shares.
const { storedFields, readFieldMock, recordFieldMock } = vi.hoisted(() => {
  const storedFields = new Map<string, 'max_tokens' | 'max_completion_tokens'>();
  const idOf = (k: { connectionId: string; configVersion: number; model: string }) => `${k.connectionId}:${k.configVersion}:${k.model}`;
  return {
    storedFields,
    readFieldMock: vi.fn(async (k: { connectionId: string; configVersion: number; model: string }) => storedFields.get(idOf(k)) ?? null),
    recordFieldMock: vi.fn((k: { connectionId: string; configVersion: number; model: string }, field: 'max_tokens' | 'max_completion_tokens') => {
      storedFields.set(idOf(k), field);
    }),
  };
});
vi.mock('../../tokenLimitFieldStore', () => ({ readTokenLimitField: readFieldMock, recordTokenLimitField: recordFieldMock }));

import { __resetGatewayFailureNotesForTests, takeGatewayFailure, takeGatewayFailureNote } from '../failureNotes';
import { __setUpstreamFetchForTests } from '../forward';
import { startModelGateway, type ModelGateway } from '../server';
import './adapter';
import { __resetReasoningMemoForTests, __resetLimitFieldMemoForTests, GATEWAY_PLACEHOLDER_KEY, openAiCompatibleAdapter } from './adapter';
import { __resetContextWindowsForTests, contextSafetyMargin } from './contextWindow';

let gw: ModelGateway;
let lastUpstream: { url: string; body: Record<string, unknown>; headers: Record<string, string> } | null = null;
let reply: (body: Record<string, unknown>) => Response;

beforeEach(async () => {
  __resetLimitFieldMemoForTests();
  __resetReasoningMemoForTests();
  storedFields.clear();
  readFieldMock.mockClear();
  recordFieldMock.mockClear();
  gw = await startModelGateway();
  __setUpstreamFetchForTests((async (url: string, init: { body: string; headers: Record<string, string> }) => {
    lastUpstream = { url, body: JSON.parse(init.body), headers: init.headers };
    return reply(lastUpstream.body);
  }) as never);
});
afterEach(async () => { __setUpstreamFetchForTests(null); await gw.close(); });

function clientFor(models = ['qwen'], aiSessionId: string | null = null, configVersion = 1) {
  const g = gw.grant({
    config: {
      source: 'gateway', kind: 'openai_compatible', partnerId: 'p', connectionId: 'c', configVersion,
      baseUrl: 'https://llm.example.com/v1',
    },
    credential: { secret: 'sk-upstream-secret-1' }, wireModels: models, orgId: 'o', aiSessionId, purpose: 'dispatch',
  });
  return new Anthropic({ baseURL: g.baseUrl, apiKey: GATEWAY_PLACEHOLDER_KEY, maxRetries: 0 });
}

const tools = [{ name: 'mcp__breeze__get_weather', description: 'w', input_schema: { type: 'object' as const, properties: { city: { type: 'string' } } } }];
const toolCall = (name: string) => Response.json({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
  tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: '{"city":"Oslo"}' } }] } }],
  usage: { prompt_tokens: 20, completion_tokens: 5 } });

describe('openai_compatible adapter (real Anthropic client through the gateway)', () => {
  it('buffered tool round trip: the upstream sees only the alias, the caller gets its own tool name back (#7795)', async () => {
    reply = (body) => toolCall((body.tools as Array<{ function: { name: string } }>)[0]!.function.name);
    const msg = await clientFor().messages.create({ model: 'qwen', max_tokens: 256, tools, messages: [{ role: 'user', content: 'weather in Oslo?' }] });
    expect(lastUpstream!.url).toBe('https://llm.example.com/v1/chat/completions');
    expect(lastUpstream!.headers.authorization).toBe('Bearer sk-upstream-secret-1');
    expect(JSON.stringify(lastUpstream!.body)).not.toContain('mcp__');
    expect(msg.stop_reason).toBe('tool_use');
    expect(msg.content[0]).toMatchObject({ type: 'tool_use', name: 'mcp__breeze__get_weather', input: { city: 'Oslo' } });
    expect(msg.usage.input_tokens).toBe(20);
  });

  it('a wrapped or caller-name form of the offered tool resolves to it (#8081)', async () => {
    for (const name of ['mcp__breeze__get_weather', 'functions.get_weather', 't_1_get_weather']) {
      reply = () => toolCall(name);
      const msg = await clientFor().messages.create({ model: 'qwen', max_tokens: 256, tools, messages: [{ role: 'user', content: 'weather in Oslo?' }] });
      expect(msg.content[0], name).toMatchObject({ type: 'tool_use', name: 'mcp__breeze__get_weather', input: { city: 'Oslo' } });
      expect(msg.stop_reason).toBe('tool_use');
    }
  });

  it('an unknown or invented tool name never becomes a tool_use', async () => {
    for (const name of ['t_0_other', 'tool_agent_run', 'weather', 'functions.tool_breeze_run']) {
      reply = () => toolCall(name);
      const msg = await clientFor().messages.create({ model: 'qwen', max_tokens: 256, tools, messages: [{ role: 'user', content: 'weather in Oslo?' }] });
      expect(msg.content.some((b) => b.type === 'tool_use')).toBe(false);
      expect(msg.stop_reason).toBe('end_turn');
    }
  });

  it('a refused batch is noted refused_tool_batch under the grant AI session, buffered and streamed (W04 #11397)', async () => {
    __resetGatewayFailureNotesForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reply = () => toolCall('t_0_other');
    await clientFor(['qwen'], 'sess-refused-buffered').messages.create({ model: 'qwen', max_tokens: 256, tools, messages: [{ role: 'user', content: 'x' }] });
    expect(takeGatewayFailure('sess-refused-buffered')).toMatchObject({ code: 'refused_tool_batch', message: expect.stringContaining('t_0_other') });
    const enc = new TextEncoder();
    reply = () => new Response(new ReadableStream({ start(c) {
      c.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"t_0_other","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n'));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
    await clientFor(['qwen'], 'sess-refused-streamed').messages.stream({ model: 'qwen', max_tokens: 64, tools, messages: [{ role: 'user', content: 'x' }] }).finalMessage();
    expect(takeGatewayFailure('sess-refused-streamed')).toMatchObject({ code: 'refused_tool_batch', message: expect.stringContaining('t_0_other') });
    warn.mockRestore();
  });

  it('streamed text: final message carries the upstream usage', async () => {
    const enc = new TextEncoder();
    reply = () => new Response(new ReadableStream({ start(c) {
      c.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'));
      c.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'));
      c.enqueue(enc.encode('data: {"choices":[],"usage":{"prompt_tokens":33,"completion_tokens":1}}\n\n'));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
    const final = await clientFor().messages.stream({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'x' }] }).finalMessage();
    expect(final.content[0]).toMatchObject({ type: 'text', text: 'hi' });
    expect(final.usage).toMatchObject({ input_tokens: 33, output_tokens: 1 });
  });

  it('upstream 401 → authentication_error without echoing the key', async () => {
    reply = () => new Response('{"error":"invalid key sk-upstream-secret-1"}', { status: 401 });
    let err: { status: number; error: unknown } | undefined;
    try {
      await clientFor().messages.create({ model: 'qwen', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
    } catch (e) { err = e as { status: number; error: unknown }; }
    expect(err?.status).toBe(401);
    expect(JSON.stringify(err?.error)).not.toContain('sk-upstream-secret-1');
  });

  const streamFailure = async (): Promise<{ status: number; message: string }> => {
    try {
      await clientFor().messages.stream({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'x' }] }).finalMessage();
    } catch (e) {
      const err = e as { status: number; error?: { error?: { message?: string } } };
      return { status: err.status, message: err.error?.error?.message ?? '' };
    }
    throw new Error('expected the stream to fail');
  };

  it('a streamed request answered with JSON (not text/event-stream) → 502, never fed to the SSE translator', async () => {
    reply = () => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }] });
    expect(await streamFailure()).toEqual({ status: 502, message: 'The endpoint did not stream its answer.' });
  });

  it('a streamed request answered with an HTML page → 502, and only a bounded prefix is read', async () => {
    let pulled = 0;
    reply = () => new Response(new ReadableStream<Uint8Array>({
      pull(c) { pulled += 1; if (pulled > 1000) { c.close(); return; } c.enqueue(new TextEncoder().encode('<html>'.padEnd(64 * 1024, 'x'))); },
    }), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    expect(await streamFailure()).toEqual({ status: 502, message: 'The endpoint did not stream its answer.' });
    expect(pulled).toBeLessThan(10);
  });

  it('a streamed 2xx with no body → 502 empty stream', async () => {
    reply = () => new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    expect(await streamFailure()).toEqual({ status: 502, message: 'The endpoint returned an empty stream.' });
  });

  it('a non-streamed 2xx whose body is not JSON → 502 upstream_malformed', async () => {
    reply = () => new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    let err: { status: number; error?: { error?: { message?: string } } } | undefined;
    try {
      await clientFor().messages.create({ model: 'qwen', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
    } catch (e) { err = e as typeof err; }
    expect(err?.status).toBe(502);
    expect(err?.error?.error?.message).toBe('The endpoint returned malformed JSON.');
  });

  it('stream diagnostics carry the grant and connection ids', async () => {
    const warns: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(' ')); });
    reply = () => new Response('data: {not json\n\n', { headers: { 'content-type': 'text/event-stream' } });
    await streamFailure().catch(() => null);
    spy.mockRestore();
    expect(warns.some((w) => /grant [0-9a-f-]{36}, connection c\)/.test(w))).toBe(true);
  });

  it('count_tokens over-estimates and never calls upstream', async () => {
    lastUpstream = null;
    const r = await clientFor().messages.countTokens({ model: 'qwen', messages: [{ role: 'user', content: 'a'.repeat(300) }] });
    expect(r.input_tokens).toBeGreaterThanOrEqual(100);
    expect(lastUpstream).toBeNull();
  });

  it('GET /v1/models lists only the bound models', async () => {
    const page = await clientFor(['qwen', 'qwen-fallback']).models.list();
    expect(page.data.map((m) => m.id)).toEqual(['qwen', 'qwen-fallback']);
  });

  it('sdkChildEnv carries no secret and pins every alias to the wire model', () => {
    const env = openAiCompatibleAdapter.sdkChildEnv({ gatewayBaseUrl: 'http://127.0.0.1:1/g/tok', wireModel: 'qwen',
      config: { source: 'gateway', kind: 'openai_compatible', partnerId: 'p', connectionId: 'c', configVersion: 1, baseUrl: 'https://llm.example.com/v1' } });
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/g/tok', ANTHROPIC_API_KEY: GATEWAY_PLACEHOLDER_KEY,
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'qwen', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen', ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen',
      ANTHROPIC_SMALL_FAST_MODEL: 'qwen', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    expect(JSON.stringify(env)).not.toContain('llm.example.com');
  });
  describe('upstream failure trace (#10591)', () => {
    const captureWarns = () => {
      const warns: string[] = [];
      const spy = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(' ')); });
      return { warns, restore: () => spy.mockRestore() };
    };
    const PROMPT = 'PROMPT-CANARY-do-not-log-me';
    const call = async (aiSessionId: string | null = null, stream = false): Promise<void> => {
      const client = clientFor(['qwen'], aiSessionId);
      const params = { model: 'qwen', max_tokens: 10, messages: [{ role: 'user' as const, content: PROMPT }] };
      try {
        if (stream) await client.messages.stream(params).finalMessage();
        else await client.messages.create(params);
      } catch { /* expected */ }
    };
    const secretBody = JSON.stringify({ error: {
      message: 'backend overloaded; request had authorization: Bearer sk-upstream-secret-1 and x-api-key sk-other-provider-key-99',
      echoed_key: 'sk-upstream-secret-1', padding: 'y'.repeat(5_000),
    } });

    it('a non-2xx is logged once with connection, model, status, latency, request id and a bounded, redacted body', async () => {
      reply = () => new Response(secretBody, { status: 500, headers: { 'x-request-id': 'req_abc123' } });
      const { warns, restore } = captureWarns();
      await call();
      restore();
      const lines = warns.filter((w) => w.includes('upstream returned HTTP'));
      expect(lines).toHaveLength(1);
      const line = lines[0]!;
      expect(line).toContain('[modelGateway] upstream returned HTTP 500');
      expect(line).toMatch(/grant [0-9a-f-]{36}, connection c/);
      expect(line).toContain('model "qwen"');
      expect(line).toContain('stream false');
      expect(line).toMatch(/latency_ms \d+/);
      expect(line).toMatch(/prompt_tokens_est \d+/);
      expect(line).toContain('upstream_request_id "req_abc123"');
      expect(line).toContain('backend overloaded');
      // Redaction: the connection key, other key shapes and auth headers never reach the log.
      expect(line).not.toContain('sk-upstream-secret-1');
      expect(line).not.toContain('sk-other-provider-key-99');
      expect(line).toContain('[redacted]');
      // Never the prompt, and the body is bounded.
      expect(line).not.toContain(PROMPT);
      expect(line.length).toBeLessThan(1_000);
    });

    it('a 401 logs the provider detail server-side (the client still gets the fixed text), key redacted', async () => {
      reply = () => new Response('{"error":"invalid api key sk-upstream-secret-1 for project acme"}', { status: 401 });
      const { warns, restore } = captureWarns();
      await call();
      restore();
      const line = warns.find((w) => w.includes('upstream returned HTTP 401'));
      expect(line).toBeDefined();
      expect(line).toContain('for project acme');
      expect(line).not.toContain('sk-upstream-secret-1');
    });

    it('an unsafe upstream request id is not logged verbatim', async () => {
      reply = () => new Response('nope', { status: 503, headers: { 'x-request-id': 'id with spaces and\\u001b[31m' } });
      const { warns, restore } = captureWarns();
      await call();
      restore();
      const line = warns.find((w) => w.includes('upstream returned HTTP 503'))!;
      expect(line).toContain('upstream_request_id none');
    });

    it('a streamed request\'s non-2xx is logged the same way', async () => {
      reply = () => new Response('{"error":"model not loaded"}', { status: 404 });
      const { warns, restore } = captureWarns();
      await call(null, true);
      restore();
      const line = warns.find((w) => w.includes('upstream returned HTTP 404'));
      expect(line).toContain('stream true');
      expect(line).toContain('model not loaded');
    });

    it('the failure reaches the chat turn as a redacted gateway note', async () => {
      __resetGatewayFailureNotesForTests();
      reply = () => new Response(secretBody, { status: 500 });
      const { restore } = captureWarns();
      await call('sess-10591');
      restore();
      const note = takeGatewayFailureNote('sess-10591');
      expect(note).toContain('The endpoint returned HTTP 500');
      expect(note).toContain('backend overloaded');
      expect(note).not.toContain('sk-upstream-secret-1');
      expect(note).not.toContain('sk-other-provider-key-99');
    });

    it('a streamed request answered without SSE is logged with its content type and a redacted snippet', async () => {
      reply = () => new Response('{"error":"use stream=false sk-upstream-secret-1"}', { headers: { 'content-type': 'application/json' } });
      const { warns, restore } = captureWarns();
      await call(null, true);
      restore();
      const line = warns.find((w) => w.includes('did not stream'));
      expect(line).toContain('content_type "application/json"');
      expect(line).toContain('use stream=false');
      expect(line).not.toContain('sk-upstream-secret-1');
    });
    it('a 2xx with a malformed body is logged and noted (upstream_malformed)', async () => {
      __resetGatewayFailureNotesForTests();
      reply = () => new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      const { warns, restore } = captureWarns();
      await call('sess-malformed');
      restore();
      const line = warns.find((w) => w.includes('upstream_malformed'));
      expect(line).toMatch(/grant [0-9a-f-]{36}, connection c/);
      expect(line).toContain('model "qwen"');
      expect(takeGatewayFailureNote('sess-malformed')).toBe('The endpoint returned malformed JSON.');
    });

    it('a streamed in-band error reaches the turn as a gateway note', async () => {
      __resetGatewayFailureNotesForTests();
      reply = () => new Response('data: {"error":{"message":"out of memory loading model"}}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      const { restore } = captureWarns();
      await call('sess-inband', true);
      restore();
      expect(takeGatewayFailureNote('sess-inband')).toContain('out of memory loading model');
    });
  });

  describe('max_tokens against the endpoint\'s context window (#10577)', () => {
    const WINDOW = 131_072;
    const PROMPT = 108_301;
    const CAPPED = WINDOW - PROMPT - contextSafetyMargin(WINDOW);
    // About 102k tokens by the gateway's byte estimate; the endpoint counts 108,301.
    const bigPrompt = 'x'.repeat(306_000);
    const rejection = (promptTokens: number, maxTokens: number) => new Response(JSON.stringify({ error: {
      message: `This server's maximum context length is ${WINDOW} tokens: this request needs a ${promptTokens + maxTokens}-token context (${promptTokens} prompt tokens plus max_tokens ${maxTokens})`,
      type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded',
    } }), { status: 400, headers: { 'content-type': 'application/json' } });
    const ok = () => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }], usage: { prompt_tokens: PROMPT, completion_tokens: 3 } });
    const sse = () => new Response(
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":108301,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );

    let sent: number[];
    /** The endpoint enforces its window for real: prompt + max_tokens over it is a 400. */
    const enforcing = (promptTokens: number, success: () => Response) => (body: Record<string, unknown>) => {
      const maxTokens = body.max_tokens as number;
      sent.push(maxTokens);
      return promptTokens + maxTokens > WINDOW ? rejection(promptTokens, maxTokens) : success();
    };
    const ask = (aiSessionId: string | null, content = bigPrompt, max_tokens = 32_000) =>
      // An explicit timeout: the client refuses a non-streaming 32k request without one.
      clientFor(['qwen'], aiSessionId).messages.create({ model: 'qwen', max_tokens, messages: [{ role: 'user', content }] }, { timeout: 30_000 });

    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      sent = [];
      __resetContextWindowsForTests();
      __resetGatewayFailureNotesForTests();
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => { warn.mockRestore(); });

    it('a rejected 108k prompt + 32k request is retried with a capped max_tokens and succeeds, with no failure note', async () => {
      reply = enforcing(PROMPT, ok);
      const msg = await ask('sess-cap');
      expect(sent).toEqual([32_000, CAPPED]);
      expect(msg.content[0]).toMatchObject({ type: 'text', text: 'OK' });
      expect(msg.usage.input_tokens).toBe(PROMPT);
      expect(takeGatewayFailureNote('sess-cap')).toBeNull();
    });

    it('a streamed request is retried the same way', async () => {
      reply = enforcing(PROMPT, sse);
      const stream = await clientFor(['qwen'], 'sess-cap-stream').messages.create({ model: 'qwen', max_tokens: 32_000, stream: true, messages: [{ role: 'user', content: bigPrompt }] });
      const text: string[] = [];
      for await (const e of stream) if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') text.push(e.delta.text);
      expect(sent).toEqual([32_000, CAPPED]);
      expect(text.join('')).toBe('OK');
      expect(takeGatewayFailureNote('sess-cap-stream')).toBeNull();
    });

    it('the learned window caps the next request up front, with no rejected call', async () => {
      reply = enforcing(PROMPT, ok);
      await ask(null);
      sent = [];
      await ask(null);
      expect(sent).toHaveLength(1);
      expect(sent[0]! + PROMPT).toBeLessThanOrEqual(WINDOW);
      expect(sent[0]!).toBeGreaterThan(CAPPED - 500);
    });

    it('a request already inside the room is sent as asked, never raised', async () => {
      reply = enforcing(PROMPT, ok);
      await ask(null);
      sent = [];
      await ask(null, bigPrompt, 2_048);
      expect(sent).toEqual([2_048]);
    });

    it('a prompt clearly over a known window fails with a specific error and no provider call', async () => {
      reply = enforcing(PROMPT, ok);
      await ask(null);
      sent = [];
      const error = await ask('sess-over', 'x'.repeat(800_000)).catch((e: unknown) => e);
      expect(sent).toEqual([]);
      expect(error).toBeInstanceOf(Anthropic.BadRequestError);
      expect((error as Error).message).toContain('131,072');
      expect(takeGatewayFailure('sess-over')).toMatchObject({
        code: 'context_window_exceeded',
        message: expect.stringMatching(/larger context window/i),
      });
    });

    it('a prompt the endpoint counts over its window is not retried and gets the specific error', async () => {
      reply = enforcing(140_000, ok);
      const error = await ask('sess-over-reported').catch((e: unknown) => e);
      expect(sent).toEqual([32_000]);
      expect(error).toBeInstanceOf(Anthropic.BadRequestError);
      expect((error as Error).message).toContain('140,000');
      expect(takeGatewayFailure('sess-over-reported')?.code).toBe('context_window_exceeded');
    });

    it('a retry also rejected for its context window gets the specific error and stops at two calls', async () => {
      reply = (body) => { sent.push(body.max_tokens as number); return rejection(PROMPT, body.max_tokens as number); };
      const error = await ask('sess-twice').catch((e: unknown) => e);
      expect(sent).toEqual([32_000, CAPPED]);
      expect(error).toBeInstanceOf(Anthropic.BadRequestError);
      expect(takeGatewayFailure('sess-twice')).toMatchObject({
        code: 'context_window_exceeded',
        message: expect.stringMatching(/larger context window/i),
      });
    });

    it('a retry rejected for another reason surfaces that reason, uncoded', async () => {
      reply = (body) => {
        sent.push(body.max_tokens as number);
        return sent.length === 1 ? rejection(PROMPT, 32_000) : new Response('{"error":{"message":"model is loading"}}', { status: 400 });
      };
      await ask('sess-retry-other').catch(() => {});
      expect(sent).toEqual([32_000, CAPPED]);
      const note = takeGatewayFailure('sess-retry-other');
      expect(note?.message).toContain('model is loading');
      expect(note?.code).toBeNull();
    });

    it('a long upstream reason stays bounded and still shows that it was cut', async () => {
      reply = () => new Response(`{"error":{"message":"${'y'.repeat(900)}"}}`, { status: 400 });
      await ask('sess-long', 'hi').catch(() => {});
      const note = takeGatewayFailure('sess-long');
      expect(note?.message.length).toBeLessThan(360);
      expect(note?.message.endsWith('…')).toBe(true);
    });

    it('with no known window the request is unchanged and another 400 is not retried', async () => {
      reply = (body) => { sent.push(body.max_tokens as number); return new Response('{"error":{"message":"temperature out of range"}}', { status: 400 }); };
      const error = await ask('sess-other-400').catch((e: unknown) => e);
      expect(sent).toEqual([32_000]);
      expect(error).toBeInstanceOf(Anthropic.BadRequestError);
      const note = takeGatewayFailure('sess-other-400');
      expect(note?.message).toContain('temperature out of range');
      expect(note?.code).toBeNull();
    });

    it('with no known window a successful request carries the caller\'s max_tokens unchanged', async () => {
      reply = (body) => { sent.push(body.max_tokens as number); return ok(); };
      await ask(null, 'hi');
      expect(sent).toEqual([32_000]);
    });
  });

  describe('compactSchemas grants (#11395)', () => {
    const sizedTools = [{
      name: 'mcp__breeze__search', description: 's',
      input_schema: { type: 'object' as const, required: ['q'], properties: { q: { type: 'string', maxLength: 50, pattern: '^a', description: 'query' } } },
    }];
    function compactClient(compactSchemas: boolean | undefined) {
      const g = gw.grant({
        config: { source: 'gateway', kind: 'openai_compatible', partnerId: 'p', connectionId: 'c', configVersion: 1, baseUrl: 'https://llm.example.com/v1' },
        credential: { secret: 'sk-upstream-secret-1' }, wireModels: ['qwen'], orgId: 'o', aiSessionId: null, purpose: 'dispatch',
        ...(compactSchemas === undefined ? {} : { compactSchemas }),
      });
      return new Anthropic({ baseURL: g.baseUrl, apiKey: GATEWAY_PLACEHOLDER_KEY, maxRetries: 0 });
    }
    // No usage upstream: input_tokens falls back to the gateway's own estimate.
    const textReply = () => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] });
    const params = () => (lastUpstream!.body.tools as Array<{ function: { parameters: unknown } }>)[0]!.function.parameters;

    it('a compactSchemas grant sends compacted parameters upstream', async () => {
      reply = textReply;
      await compactClient(true).messages.create({ model: 'qwen', max_tokens: 64, tools: sizedTools, messages: [{ role: 'user', content: 'x' }] });
      expect(params()).toEqual({ type: 'object', required: ['q'], properties: { q: { type: 'string', description: 'query' } } });
    });

    it('without compactSchemas the upstream parameters are unchanged', async () => {
      reply = textReply;
      await compactClient(undefined).messages.create({ model: 'qwen', max_tokens: 64, tools: sizedTools, messages: [{ role: 'user', content: 'x' }] });
      expect(params()).toEqual(sizedTools[0]!.input_schema);
    });

    it('a compactSchemas grant estimates the translated body it sends, not the SDK payload', async () => {
      reply = textReply;
      const big = [{ ...sizedTools[0]!, input_schema: { type: 'object' as const, properties: { q: { type: 'string', pattern: 'p'.repeat(6000) } } } }];
      const compact = await compactClient(true).messages.create({ model: 'qwen', max_tokens: 64, tools: big, messages: [{ role: 'user', content: 'x' }] });
      const full = await compactClient(false).messages.create({ model: 'qwen', max_tokens: 64, tools: big, messages: [{ role: 'user', content: 'x' }] });
      // The 6,000-byte pattern is not sent under compaction, so it is not estimated (6,000 / 3 = 2,000 tokens).
      expect(full.usage.input_tokens - compact.usage.input_tokens).toBeGreaterThan(1900);
    });
  });
});

describe('known windows and persisted observations on the grant (#11396)', () => {
  const WINDOW = 8_192;
  const rejection = (maxTokens: number) => new Response(JSON.stringify({ error: {
    message: `This server's maximum context length is ${WINDOW} tokens: this request needs a ${3_000 + maxTokens}-token context (3000 prompt tokens plus max_tokens ${maxTokens})`,
    type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded',
  } }), { status: 400, headers: { 'content-type': 'application/json' } });
  const ok = () => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }], usage: { prompt_tokens: 3_000, completion_tokens: 3 } });
  let sent: number[];
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    sent = [];
    __resetContextWindowsForTests();
    recordObservedMock.mockReset();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { warn.mockRestore(); });

  const OBSERVERS = new Map([
    ['qwen', { offeringId: 'off-primary', partnerId: 'p' }],
    ['qwen-fallback', { offeringId: 'off-fallback', partnerId: 'p' }],
  ]);
  function client(opts: {
    purpose?: 'dispatch' | 'verification';
    knownWindows?: Map<string, { window: number; source: 'override' | 'discovered' | 'observed' }>;
    observers?: typeof OBSERVERS;
  } = {}) {
    const base = {
      config: { source: 'gateway' as const, kind: 'openai_compatible' as const, partnerId: 'p', connectionId: 'c-known', configVersion: 7, baseUrl: 'https://llm.example.com/v1' },
      credential: { secret: 'sk-upstream-secret-1' }, wireModels: ['qwen', 'qwen-fallback'], aiSessionId: null,
      ...(opts.knownWindows ? { knownWindows: opts.knownWindows } : {}),
      ...(opts.observers ? { observers: opts.observers } : {}),
    };
    const g = opts.purpose === 'verification'
      ? gw.grant({ ...base, purpose: 'verification', orgId: null })
      : gw.grant({ ...base, purpose: 'dispatch', orgId: 'o' });
    return new Anthropic({ baseURL: g.baseUrl, apiKey: GATEWAY_PLACEHOLDER_KEY, maxRetries: 0 });
  }
  const ask = (c: Anthropic, model = 'qwen') =>
    c.messages.create({ model, max_tokens: 32_000, messages: [{ role: 'user', content: 'hi' }] }, { timeout: 30_000 });

  it('a known window caps the FIRST request (no rejection needed)', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return ok(); };
    await ask(client({ knownWindows: new Map([['qwen', { window: WINDOW, source: 'discovered' }]]) }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!).toBeLessThan(WINDOW);
    expect(sent[0]!).toBeGreaterThan(WINDOW - 1_000);
  });

  it('control: without a known window the first request asks for 32,000', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return ok(); };
    await ask(client());
    expect(sent).toEqual([32_000]);
  });

  it('a known window is per wire model: the fallback model is not capped by the primary\'s', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return ok(); };
    await ask(client({ knownWindows: new Map([['qwen', { window: WINDOW, source: 'discovered' }]]) }), 'qwen-fallback');
    expect(sent).toEqual([32_000]);
  });

  it('a rejection is persisted under the wire model that was sent: the primary\'s offering', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return sent.length === 1 ? rejection(32_000) : ok(); };
    await ask(client({ observers: OBSERVERS }));
    expect(recordObservedMock).toHaveBeenCalledOnce();
    expect(recordObservedMock).toHaveBeenCalledWith({ offeringId: 'off-primary', partnerId: 'p', configVersion: 7, contextWindow: WINDOW });
  });

  it('a refusal-fallback model\'s rejection targets the fallback offering, never the primary', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return sent.length === 1 ? rejection(32_000) : ok(); };
    await ask(client({ observers: OBSERVERS }), 'qwen-fallback');
    expect(recordObservedMock).toHaveBeenCalledOnce();
    expect(recordObservedMock.mock.calls[0]![0]).toMatchObject({ offeringId: 'off-fallback' });
  });

  it('a verification grant (no observers) persists nothing', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return sent.length === 1 ? rejection(32_000) : ok(); };
    await ask(client({ purpose: 'verification' }));
    expect(sent).toHaveLength(2);
    expect(recordObservedMock).not.toHaveBeenCalled();
  });

  it('a throwing observation write leaves the adapter\'s answer unchanged', async () => {
    recordObservedMock.mockImplementation(() => { throw new Error('boom'); });
    reply = (body) => { sent.push(body.max_tokens as number); return sent.length === 1 ? rejection(32_000) : ok(); };
    const msg = await ask(client({ observers: OBSERVERS }));
    expect(msg.content[0]).toMatchObject({ type: 'text', text: 'OK' });
    expect(sent).toHaveLength(2);
  });
});

describe('a stale observed window is a floor until the endpoint serves more (#11393)', () => {
  const WINDOW = 8_192;
  const OBSERVED_AT = Date.parse('2026-11-11T09:00:00Z');
  const STALE = { window: WINDOW, source: 'observed' as const, stale: true as const, observedAt: OBSERVED_AT };
  const OBSERVERS = new Map([['qwen', { offeringId: 'off-primary', partnerId: 'p' }]]);
  const ok = (promptTokens: number | null) => Response.json({
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
    ...(promptTokens === null ? {} : { usage: { prompt_tokens: promptTokens, completion_tokens: 3 } }),
  });
  const sse = (promptTokens: number) => new Response(
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n'
    + `data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":${promptTokens},"completion_tokens":3}}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
  let sent: number[];
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    sent = [];
    __resetContextWindowsForTests();
    clearDisprovenMock.mockReset();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { warn.mockRestore(); });

  function client(known: { window: number; source: 'override' | 'discovered' | 'observed'; stale?: true; observedAt?: number } = STALE, purpose: 'dispatch' | 'verification' = 'dispatch') {
    const base = {
      config: { source: 'gateway' as const, kind: 'openai_compatible' as const, partnerId: 'p', connectionId: 'c-floor', configVersion: 9, baseUrl: 'https://llm.example.com/v1' },
      credential: { secret: 'sk-upstream-secret-1' }, wireModels: ['qwen'], aiSessionId: null,
      knownWindows: new Map([['qwen', known]]),
      ...(purpose === 'dispatch' ? { observers: OBSERVERS } : {}),
    };
    const g = purpose === 'verification'
      ? gw.grant({ ...base, purpose: 'verification', orgId: null })
      : gw.grant({ ...base, purpose: 'dispatch', orgId: 'o' });
    return new Anthropic({ baseURL: g.baseUrl, apiKey: GATEWAY_PLACEHOLDER_KEY, maxRetries: 0 });
  }
  const ask = (c: Anthropic, content = 'hi') =>
    c.messages.create({ model: 'qwen', max_tokens: 32_000, messages: [{ role: 'user', content }] }, { timeout: 30_000 });

  it('a stale observed window still caps the first request (no refusal round trip)', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return ok(3_000); };
    await ask(client());
    expect(sent).toHaveLength(1);
    expect(sent[0]!).toBeLessThan(WINDOW);
    expect(clearDisprovenMock).not.toHaveBeenCalled();
  });

  it('a stale observed window never refuses before send: a prompt well over it reaches the endpoint', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return ok(20_000); };
    const msg = await ask(client(), 'x'.repeat(60_000));
    expect(sent).toHaveLength(1);
    expect(msg.content[0]).toMatchObject({ type: 'text', text: 'OK' });
  });

  it('a served prompt larger than the stored window clears it, and the next request is not capped from it', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return ok(9_000); };
    const c = client();
    await ask(c);
    expect(clearDisprovenMock).toHaveBeenCalledOnce();
    expect(clearDisprovenMock).toHaveBeenCalledWith({
      offeringId: 'off-primary', partnerId: 'p', configVersion: 9, disprovenWindow: WINDOW, observedAt: OBSERVED_AT, servedPromptTokens: 9_000,
    });
    sent = [];
    await ask(c);
    expect(sent).toEqual([32_000]);
  });

  it('a streamed answer carries the same evidence', async () => {
    reply = (body) => { sent.push(body.max_tokens as number); return sse(9_000); };
    await client().messages.stream({ model: 'qwen', max_tokens: 32_000, messages: [{ role: 'user', content: 'hi' }] }).finalMessage();
    expect(clearDisprovenMock).toHaveBeenCalledWith(expect.objectContaining({ disprovenWindow: WINDOW, servedPromptTokens: 9_000 }));
  });

  it('a streamed answer without usage is no evidence', async () => {
    reply = () => new Response(
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
    await client().messages.stream({ model: 'qwen', max_tokens: 32_000, messages: [{ role: 'user', content: 'x'.repeat(60_000) }] }).finalMessage();
    expect(clearDisprovenMock).not.toHaveBeenCalled();
  });

  it('an observed window without its observed_at clears nothing (the clear could not tell it from a newer row of the same value)', async () => {
    reply = () => ok(9_000);
    const { observedAt: _drop, ...noStamp } = STALE;
    await ask(client(noStamp));
    expect(clearDisprovenMock).not.toHaveBeenCalled();
  });

  it('control: a served prompt within the window clears nothing', async () => {
    reply = () => ok(8_000);
    await ask(client());
    expect(clearDisprovenMock).not.toHaveBeenCalled();
  });

  it('no reported usage is no evidence: the gateway\'s own estimate never clears a window', async () => {
    reply = () => ok(null);
    await ask(client(), 'x'.repeat(60_000));
    expect(clearDisprovenMock).not.toHaveBeenCalled();
  });

  it('an override or a listed window is never cleared by a served prompt', async () => {
    reply = () => ok(9_000);
    await ask(client({ window: WINDOW, source: 'override' }));
    await ask(client({ window: WINDOW, source: 'discovered' }));
    expect(clearDisprovenMock).not.toHaveBeenCalled();
  });

  it('a verification grant (no observers) clears nothing', async () => {
    reply = () => ok(9_000);
    await ask(client(STALE, 'verification'));
    expect(clearDisprovenMock).not.toHaveBeenCalled();
  });

  it('a throwing clear leaves the answer unchanged', async () => {
    clearDisprovenMock.mockImplementation(() => { throw new Error('boom'); });
    reply = () => ok(9_000);
    const msg = await ask(client());
    expect(msg.content[0]).toMatchObject({ type: 'text', text: 'OK' });
  });
});

describe('max_tokens rejected as unsupported by a newer model (#13774)', () => {
  it('retries once with max_completion_tokens when the endpoint rejects max_tokens as an unsupported parameter', async () => {
    const sent: string[] = [];
    reply = (body) => {
      if (body.max_completion_tokens === undefined) {
        sent.push('max_tokens');
        return new Response(JSON.stringify({ error: {
          message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
          type: 'invalid_request_error', param: 'max_tokens', code: 'unsupported_parameter',
        } }), { status: 400 });
      }
      sent.push('max_completion_tokens');
      expect(body.max_tokens).toBeUndefined();
      return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        usage: { prompt_tokens: 5, completion_tokens: 1 } });
    };
    const msg = await clientFor().messages.create({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
    expect(sent).toEqual(['max_tokens', 'max_completion_tokens']);
    expect(msg.content[0]).toMatchObject({ type: 'text', text: 'OK' });
  });
});

describe('the limit field is remembered per connection and model (#13774)', () => {
  const unsupported = () => new Response(JSON.stringify({ error: {
    message: "Unsupported parameter: 'max_tokens'", type: 'invalid_request_error', param: 'max_tokens', code: 'unsupported_parameter',
  } }), { status: 400 });
  const ok = () => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
    usage: { prompt_tokens: 5, completion_tokens: 1 } });

  it('a later request sends max_completion_tokens directly, without a failed round trip', async () => {
    const sent: string[] = [];
    reply = (body) => {
      sent.push(body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens');
      return body.max_completion_tokens === undefined ? unsupported() : ok();
    };
    const client = clientFor();
    await client.messages.create({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
    const second = await client.messages.create({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'again' }] });
    expect(sent).toEqual(['max_tokens', 'max_completion_tokens', 'max_completion_tokens']);
    expect(second.content[0]).toMatchObject({ type: 'text', text: 'OK' });
  });

  it('does not reuse the memo for another model or a newer connection config', async () => {
    const sent: string[] = [];
    reply = (body) => {
      const model = String(body.model);
      const field = body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens';
      sent.push(`${model}:${field}`);
      if (model === 'qwen' && field === 'max_tokens' && sent.length === 1) return unsupported();
      return ok();
    };

    await clientFor().messages.create({
      model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'learn' }],
    });
    await clientFor(['qwen', 'mistral']).messages.create({
      model: 'mistral', max_tokens: 64, messages: [{ role: 'user', content: 'other model' }],
    });
    await clientFor(['qwen'], null, 2).messages.create({
      model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'updated config' }],
    });

    expect(sent).toEqual([
      'qwen:max_tokens', 'qwen:max_completion_tokens',
      'mistral:max_tokens', 'qwen:max_tokens',
    ]);
  });

  it('keeps the remembered field when a later context-window retry lowers the limit', async () => {
    const sent: Array<{ field: string; value: number }> = [];
    const warningLines: string[] = [];
    const warning = vi.spyOn(console, 'warn').mockImplementation((...args) => {
      warningLines.push(args.map(String).join(' '));
    });
    reply = (body) => {
      const field = body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens';
      const value = body[field] as number;
      sent.push({ field, value });
      if (sent.length === 1) {
        return new Response(JSON.stringify({ error: {
          message: 'UNIQUE_PROVIDER_ERROR_BODY_MARKER: max_tokens is unsupported',
          type: 'invalid_request_error', param: 'max_tokens', code: 'unsupported_parameter',
        } }), { status: 400, headers: { 'x-request-id': 'req-test-123' } });
      }
      if (sent.length === 2) {
        const contextWindow = 8_192;
        const promptTokens = 3_000;
        return new Response(JSON.stringify({ error: {
          message: `This server's maximum context length is ${contextWindow} tokens: this request needs a ${promptTokens + value}-token context (${promptTokens} prompt tokens plus max_tokens ${value})`,
          type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded',
        } }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        usage: { prompt_tokens: 3_000, completion_tokens: 1 } });
    };

    try {
      const result = await clientFor().messages.create({ model: 'qwen', max_tokens: 32_000, messages: [{ role: 'user', content: 'hi' }] }, { timeout: 30_000 });
      expect(result.content[0]).toMatchObject({ type: 'text', text: 'OK' });
    } finally {
      warning.mockRestore();
    }

    expect(sent.map(({ field }) => field)).toEqual(['max_tokens', 'max_completion_tokens', 'max_completion_tokens']);
    expect(sent[2]!.value).toBeLessThan(sent[1]!.value);
    expect(warningLines.join('\n')).toContain('req-test-123');
    expect(warningLines.join('\n')).not.toContain('UNIQUE_PROVIDER_ERROR_BODY_MARKER');
  });

  it('a 400 for another parameter is not retried', async () => {
    const sent: string[] = [];
    reply = (body) => {
      sent.push(body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens');
      return new Response(JSON.stringify({ error: { message: 'bad temperature', param: 'temperature', code: 'unsupported_parameter' } }), { status: 400 });
    };
    await expect(clientFor().messages.create({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow();
    expect(sent).toEqual(['max_tokens']);
  });

  it('a non-JSON 400 is not retried', async () => {
    const sent: string[] = [];
    reply = (body) => {
      sent.push(body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens');
      return new Response('<html>bad request</html>', { status: 400 });
    };
    await expect(clientFor().messages.create({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow();
    expect(sent).toEqual(['max_tokens']);
  });

  it('a second rejection on the retry is surfaced, not looped', async () => {
    const sent: string[] = [];
    reply = (body) => {
      sent.push(body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens');
      return unsupported();
    };
    await expect(clientFor().messages.create({ model: 'qwen', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow();
    expect(sent).toEqual(['max_tokens', 'max_completion_tokens']);
  });
});

describe('the limit field is persisted and shared by processes (#13800)', () => {
  const refuse = (param: string) => new Response(JSON.stringify({ error: {
    message: `Unsupported parameter: '${param}'`, type: 'invalid_request_error', param, code: 'unsupported_parameter',
  } }), { status: 400 });
  const ok = () => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
    usage: { prompt_tokens: 5, completion_tokens: 1 } });
  const fieldOf = (body: Record<string, unknown>) => (body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens');
  /** An endpoint that accepts exactly one of the two fields. */
  const accepting = (accepted: string, sent: string[]) => (body: Record<string, unknown>) => {
    const field = fieldOf(body);
    sent.push(`${String(body.model)}:${field}`);
    return field === accepted ? ok() : refuse(field);
  };
  const ask = (client: Anthropic, model = 'qwen') =>
    client.messages.create({ model, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });

  it('after a restart the first request sends the stored field, with no failed round trip', async () => {
    const sent: string[] = [];
    reply = accepting('max_completion_tokens', sent);
    await ask(clientFor());
    __resetLimitFieldMemoForTests();
    await ask(clientFor());
    expect(sent).toEqual(['qwen:max_tokens', 'qwen:max_completion_tokens', 'qwen:max_completion_tokens']);
  });

  it('a stored value is not used for another model or a newer connection config', async () => {
    const sent: string[] = [];
    storedFields.set('c:1:qwen', 'max_completion_tokens');
    reply = (body) => { sent.push(`${String(body.model)}:${fieldOf(body)}`); return ok(); };
    await ask(clientFor(['qwen', 'mistral']), 'mistral');
    await ask(clientFor(['qwen'], null, 2));
    expect(sent).toEqual(['mistral:max_tokens', 'qwen:max_tokens']);
  });

  it('a wrong stored value is corrected on the provider error, and the correction is stored', async () => {
    const sent: string[] = [];
    storedFields.set('c:1:qwen', 'max_completion_tokens');
    reply = accepting('max_tokens', sent);
    await ask(clientFor());
    await ask(clientFor());
    expect(sent).toEqual(['qwen:max_completion_tokens', 'qwen:max_tokens', 'qwen:max_tokens']);
    expect(storedFields.get('c:1:qwen')).toBe('max_tokens');
  });

  it('a wrong in-process value is corrected too', async () => {
    const sent: string[] = [];
    reply = accepting('max_completion_tokens', sent);
    await ask(clientFor());
    reply = accepting('max_tokens', sent);
    await ask(clientFor());
    expect(sent.slice(2)).toEqual(['qwen:max_completion_tokens', 'qwen:max_tokens']);
    expect(storedFields.get('c:1:qwen')).toBe('max_tokens');
  });

  it('an endpoint that accepts max_tokens stores nothing and reads the store once', async () => {
    const sent: string[] = [];
    reply = accepting('max_tokens', sent);
    await ask(clientFor());
    await ask(clientFor());
    expect(sent).toEqual(['qwen:max_tokens', 'qwen:max_tokens']);
    expect(recordFieldMock).not.toHaveBeenCalled();
    expect(readFieldMock).toHaveBeenCalledTimes(1);
  });

  it('an endpoint that refuses both fields stores nothing', async () => {
    reply = (body) => refuse(fieldOf(body));
    await expect(ask(clientFor())).rejects.toThrow();
    expect(recordFieldMock).not.toHaveBeenCalled();
  });

  it('a write that failed is made again on the next successful request', async () => {
    const sent: string[] = [];
    reply = accepting('max_completion_tokens', sent);
    recordFieldMock.mockImplementationOnce((_k, _field, onFailure?: () => void) => { onFailure?.(); });
    await ask(clientFor());
    expect(storedFields.size).toBe(0);
    await ask(clientFor());
    await ask(clientFor());
    expect(storedFields.get('c:1:qwen')).toBe('max_completion_tokens');
    expect(recordFieldMock).toHaveBeenCalledTimes(2);
  });

  it('the newer field is stored when the retry fails for an unrelated reason', async () => {
    reply = (body) => (fieldOf(body) === 'max_tokens' ? refuse('max_tokens') : new Response('busy', { status: 429 }));
    await expect(ask(clientFor())).rejects.toThrow();
    expect(storedFields.get('c:1:qwen')).toBe('max_completion_tokens');
  });

  it('a remembered newer field refused as unknown_parameter is corrected', async () => {
    const sent: string[] = [];
    storedFields.set('c:1:qwen', 'max_completion_tokens');
    reply = (body) => {
      sent.push(fieldOf(body));
      return fieldOf(body) === 'max_tokens' ? ok() : new Response(JSON.stringify({ error: {
        message: 'Unrecognized request argument', param: 'max_completion_tokens', code: 'unknown_parameter',
      } }), { status: 400 });
    };
    await ask(clientFor());
    expect(sent).toEqual(['max_completion_tokens', 'max_tokens']);
    expect(storedFields.get('c:1:qwen')).toBe('max_tokens');
  });

  it('the in-process value is not shared between connections', async () => {
    const sent: string[] = [];
    reply = accepting('max_completion_tokens', sent);
    await ask(clientFor());
    reply = accepting('max_tokens', sent);
    const g = gw.grant({
      config: { source: 'gateway', kind: 'openai_compatible', partnerId: 'p2', connectionId: 'd', configVersion: 1, baseUrl: 'https://llm.example.com/v1' },
      credential: { secret: 'sk-upstream-secret-1' }, wireModels: ['qwen'], orgId: 'o2', aiSessionId: null, purpose: 'dispatch',
    });
    await ask(new Anthropic({ baseURL: g.baseUrl, apiKey: GATEWAY_PLACEHOLDER_KEY, maxRetries: 0 }));
    expect(sent.slice(2)).toEqual(['qwen:max_tokens']);
  });

  it('a verification grant stores what it learned', async () => {
    const sent: string[] = [];
    reply = accepting('max_completion_tokens', sent);
    const g = gw.grant({
      config: { source: 'gateway', kind: 'openai_compatible', partnerId: 'p', connectionId: 'c', configVersion: 1, baseUrl: 'https://llm.example.com/v1' },
      credential: { secret: 'sk-upstream-secret-1' }, wireModels: ['qwen'], orgId: null, aiSessionId: null, purpose: 'verification',
    });
    await ask(new Anthropic({ baseURL: g.baseUrl, apiKey: GATEWAY_PLACEHOLDER_KEY, maxRetries: 0 }));
    expect(storedFields.get('c:1:qwen')).toBe('max_completion_tokens');
  });
});

describe('function tools refused for reasoning effort (#14453)', () => {
  const refusal = () => new Response(JSON.stringify({ error: {
    message: "Function tools with reasoning_effort are not supported for this model in /v1/chat/completions. Please use /v1/responses instead, or set reasoning_effort to 'none'.",
    type: 'invalid_request_error', param: 'reasoning_effort', code: 'unsupported_parameter',
  } }), { status: 400 });
  const ok = () => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
    usage: { prompt_tokens: 5, completion_tokens: 1 } });
  const ask = (client: Anthropic, withTools = true) => client.messages.create({
    model: 'qwen', max_tokens: 64, ...(withTools ? { tools } : {}), messages: [{ role: 'user', content: 'hi' }],
  });

  it('retries once with reasoning_effort "none" and remembers it for the connection and model', async () => {
    const sent: unknown[] = [];
    reply = (body) => { sent.push(body.reasoning_effort); return body.reasoning_effort === 'none' ? ok() : refusal(); };
    const client = clientFor();
    const first = await ask(client);
    const second = await ask(client);
    expect(sent).toEqual([undefined, 'none', 'none']);
    expect(first.content[0]).toMatchObject({ type: 'text', text: 'OK' });
    expect(second.content[0]).toMatchObject({ type: 'text', text: 'OK' });
  });

  it('matches on the structured param even when the message wording differs', async () => {
    const sent: unknown[] = [];
    reply = (body) => {
      sent.push(body.reasoning_effort);
      return body.reasoning_effort === 'none' ? ok() : new Response(JSON.stringify({ error: { message: 'nope', param: 'reasoning_effort', code: 'invalid_value' } }), { status: 400 });
    };
    await ask(clientFor());
    expect(sent).toEqual([undefined, 'none']);
  });

  it('falls back to the message text when the provider gives no code or param', async () => {
    const sent: unknown[] = [];
    reply = (body) => {
      sent.push(body.reasoning_effort);
      return body.reasoning_effort === 'none' ? ok()
        : new Response(JSON.stringify({ error: { message: 'Function tools with reasoning_effort are not supported' } }), { status: 400 });
    };
    await ask(clientFor());
    expect(sent).toEqual([undefined, 'none']);
  });

  it('an endpoint that accepts the first request never sees a second one or a reasoning field', async () => {
    const sent: unknown[] = [];
    reply = (body) => { sent.push(body.reasoning_effort); return ok(); };
    await ask(clientFor());
    expect(sent).toEqual([undefined]);
  });

  it('does not retry a request without tools', async () => {
    const sent: unknown[] = [];
    reply = (body) => { sent.push(body.reasoning_effort); return refusal(); };
    await expect(ask(clientFor(), false)).rejects.toThrow();
    expect(sent).toEqual([undefined]);
  });

  it('a 400 that does not name reasoning effort passes through unchanged and is not retried', async () => {
    const sent: unknown[] = [];
    reply = (body) => {
      sent.push(body.reasoning_effort);
      return new Response(JSON.stringify({ error: { message: 'Invalid schema for function', param: 'tools', code: 'invalid_function_parameters' } }), { status: 400 });
    };
    await expect(ask(clientFor())).rejects.toThrow(/Invalid schema for function/);
    expect(sent).toEqual([undefined]);
  });

  it('is not remembered for another model or a newer connection config', async () => {
    const sent: string[] = [];
    reply = (body) => { sent.push(`${String(body.model)}:${String(body.reasoning_effort)}`); return body.reasoning_effort === 'none' ? ok() : refusal(); };
    await ask(clientFor(['qwen']));
    await ask(clientFor(['qwen'], null, 2));
    expect(sent).toEqual(['qwen:undefined', 'qwen:none', 'qwen:undefined', 'qwen:none']);
  });

  it('when the retry is refused too, the full reason is surfaced with the Responses API marker, and nothing is remembered', async () => {
    const sent: unknown[] = [];
    reply = (body) => { sent.push(body.reasoning_effort); return refusal(); };
    const client = clientFor();
    await expect(ask(client)).rejects.toThrow(/responses_api_required/);
    expect(sent).toEqual([undefined, 'none']);
    await expect(ask(client)).rejects.toThrow();
    expect(sent).toEqual([undefined, 'none', undefined, 'none']);
  });

  it('a retry refused for another reason (none unsupported) keeps both reasons and is not marked Responses-only', async () => {
    reply = (body) => body.reasoning_effort === 'none'
      ? new Response(JSON.stringify({ error: { message: "Unsupported value: 'none'.", param: 'reasoning_effort', code: 'unsupported_value' } }), { status: 400 })
      : refusal();
    const err = await ask(clientFor()).catch((e: Error) => e) as Error;
    expect(err.message).toContain("Unsupported value: 'none'");
    expect(err.message).toContain('first refusal');
    expect(err.message).not.toContain('responses_api_required');
  });

  it('a remembered none that is refused anyway is forgotten and the next request starts without it', async () => {
    const sent: unknown[] = [];
    let mode: 'accept' | 'refuse' = 'accept';
    reply = (body) => {
      sent.push(body.reasoning_effort);
      if (mode === 'refuse') return refusal();
      return body.reasoning_effort === 'none' ? ok() : refusal();
    };
    const client = clientFor();
    await ask(client); // learns none
    mode = 'refuse';
    await expect(ask(client)).rejects.toThrow(/responses_api_required/);
    mode = 'accept';
    await ask(client);
    expect(sent).toEqual([undefined, 'none', 'none', undefined, 'none']);
  });

  it('retries a streamed request the same way', async () => {
    const enc = new TextEncoder();
    const sent: unknown[] = [];
    reply = (body) => {
      sent.push(body.reasoning_effort);
      if (body.reasoning_effort !== 'none') return refusal();
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
        c.close();
      } }), { headers: { 'content-type': 'text/event-stream' } });
    };
    const msg = await clientFor().messages.stream({ model: 'qwen', max_tokens: 64, tools, messages: [{ role: 'user', content: 'hi' }] }).finalMessage();
    expect(sent).toEqual([undefined, 'none']);
    expect(msg.content[0]).toMatchObject({ type: 'text', text: 'OK' });
  });

  it('a max_tokens refusal followed by a reasoning refusal ends with one request carrying both fixes', async () => {
    const sent: Array<{ limit: string; effort: unknown }> = [];
    reply = (body) => {
      const limit = body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens';
      sent.push({ limit, effort: body.reasoning_effort });
      if (limit === 'max_tokens') {
        return new Response(JSON.stringify({ error: { message: 'x', param: 'max_tokens', code: 'unsupported_parameter' } }), { status: 400 });
      }
      return body.reasoning_effort === 'none' ? ok() : refusal();
    };
    await ask(clientFor());
    expect(sent.at(-1)).toEqual({ limit: 'max_completion_tokens', effort: 'none' });
    expect(sent.length).toBeLessThanOrEqual(3);
  });

  it('the chat-turn note carries the reason without the internal marker', async () => {
    __resetGatewayFailureNotesForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reply = () => refusal();
    await ask(clientFor(['qwen'], 'sess-marker')).catch(() => {});
    expect(takeGatewayFailure('sess-marker')?.message).not.toContain('responses_api_required');
    warn.mockRestore();
  });

  it('the upstream reason reaches the caller well past 300 characters, while the chat-turn note stays short', async () => {
    __resetGatewayFailureNotesForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tail = 'ACTIONABLE_TAIL_MARKER';
    reply = () => new Response(JSON.stringify({ error: { message: `${'x'.repeat(900)} ${tail}`, code: 'other' } }), { status: 400 });
    const err = await ask(clientFor(['qwen'], 'sess-long-reason')).catch((e: Error) => e);
    expect((err as Error).message).toContain(tail);
    expect(takeGatewayFailure('sess-long-reason')?.message.length).toBeLessThan(360);
    warn.mockRestore();
  });
});
