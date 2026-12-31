import { assertBoundModel, registerGatewayAdapter, type GatewayAdapter } from '../adapter';
import { joinByoUrl } from '../byoEndpointPolicy';
import { noteGatewayFailure } from '../failureNotes';
import { forwardUpstream, readUpstreamErrorText } from '../forward';
import { GATEWAY_UPSTREAM_DETAIL_MAX } from '../limits';
import { scrubSecrets } from '../scrub';
import { GatewayError, gatewayErrorBody, type AnthropicErrorType, type GatewayGrantRecord, type GatewayResponse } from '../types';
import {
  contextWindowExceededMessage,
  parseContextLimitRejection,
  planAfterRejection,
  noteServedPrompt,
  planRequest,
  rememberContextLimit,
  type ContextWindowKey,
  type ReportedContextLimit,
} from './contextWindow';
import { clearDisprovenContextWindow, recordObservedContextWindow } from '../../contextWindowObservation';
import { readTokenLimitField, recordTokenLimitField, type TokenLimitFieldKey } from '../../tokenLimitFieldStore';
import type { AiTokenLimitField } from '../../../../db/schema';
import type { OaiUsage } from './types';
import { genMessageId, translateChatResponse } from './translateResponse';
import { translateChatStream } from './translateStream';
import { translateMessagesRequest } from './translateRequest';

export const GATEWAY_PLACEHOLDER_KEY = 'breeze-gateway';

const json = (status: number, body: unknown): GatewayResponse => ({
  status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)),
});

function parseJson(body: Buffer): unknown {
  try { return JSON.parse(body.toString('utf8')); } catch {
    throw new GatewayError(400, 'invalid_request_error', 'bad_json', 'Request body is not JSON.');
  }
}

export function estimateInputTokens(body: unknown): number {
  const b = (body ?? {}) as Record<string, unknown>;
  const text = JSON.stringify({ s: b.system ?? null, m: b.messages ?? [], t: b.tools ?? [] });
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

function isEventStream(contentType: string | null): boolean {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase() === 'text/event-stream';
}

function upstreamErrorType(status: number): AnthropicErrorType {
  if (status === 429) return 'rate_limit_error';
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 400 || status === 404 || status === 422) return 'invalid_request_error';
  if (status === 413) return 'request_too_large';
  return 'api_error';
}

/** Diagnostics for one upstream call; never the prompt, the completion or a header value other than the request id. */
interface UpstreamCallContext { model: string; stream: boolean; startedAt: number; promptTokensEstimate: number }

/** Upstream request-id headers, in preference order. */
const REQUEST_ID_HEADERS = ['x-request-id', 'request-id', 'openai-request-id', 'x-amzn-requestid', 'cf-ray'];
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The upstream's request id, only when it is a plain bounded token (never logged otherwise). */
function upstreamRequestId(res: Response): string | null {
  for (const name of REQUEST_ID_HEADERS) {
    const v = res.headers.get(name);
    if (v !== null) return SAFE_REQUEST_ID.test(v) ? v : null;
  }
  return null;
}

/**
 * One structured line per failed upstream call (#10591). Ids, model, status,
 * latency and request id identify the call; `detail` is the scrubbed, bounded
 * body from readUpstreamErrorText. Request headers and the prompt never appear.
 */
function logUpstreamFailure(grant: GatewayGrantRecord, call: UpstreamCallContext, what: string, res: Response, detail: string): void {
  const requestId = upstreamRequestId(res);
  console.warn(`[modelGateway] ${what} (grant ${grant.id}, connection ${grant.config.connectionId}, `
    + `model ${JSON.stringify(call.model)}, stream ${call.stream}, latency_ms ${Date.now() - call.startedAt}, `
    + `prompt_tokens_est ${call.promptTokensEstimate}, upstream_request_id ${requestId === null ? 'none' : JSON.stringify(requestId)})`
    + `${detail ? `: ${detail}` : ''}`);
}

/** Characters of a failed upstream's scrubbed reason shown in a log line or a chat turn. */
const UPSTREAM_DETAIL_MAX = 300;

const shortDetail = (grant: GatewayGrantRecord, detail: string): string =>
  scrubSecrets(detail, [grant.credential.secret], UPSTREAM_DETAIL_MAX);

function upstreamError(res: Response, grant: GatewayGrantRecord, call: UpstreamCallContext, fullDetail: string): GatewayResponse {
  const type = upstreamErrorType(res.status);
  const detail = shortDetail(grant, fullDetail.replace(RESPONSES_API_REQUIRED_MARKER, '').trim());
  logUpstreamFailure(grant, call, `upstream returned HTTP ${res.status}`, res, detail);
  const messageWith = (reason: string): string => type === 'authentication_error'
    ? 'The endpoint rejected the connection\'s key.'
    : `The endpoint returned HTTP ${res.status}${reason ? `: ${reason}` : ''}`;
  // The CLI retries on its own and then reports a generic error; this lets the
  // chat turn name the endpoint's reason instead (scrubbed, no URL or key).
  noteGatewayFailure(grant.aiSessionId, messageWith(detail));
  // The error body the caller reads keeps the longer reason (#14453): a direct
  // caller such as verification saves it, and its tail is the actionable part.
  const message = messageWith(scrubSecrets(fullDetail, [grant.credential.secret], GATEWAY_UPSTREAM_DETAIL_MAX));
  const status = res.status >= 400 && res.status < 600 ? res.status : 502;
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(gatewayErrorBody(type, message)) };
}

/** The prompt does not fit the model: a 400 the CLI does not retry, named for the turn's settlement (#10577). */
function contextWindowRefusal(grant: GatewayGrantRecord, call: UpstreamCallContext, contextWindow: number, promptTokens: number): GatewayResponse {
  console.warn(`[modelGateway] request does not fit the context window (grant ${grant.id}, connection ${grant.config.connectionId}, `
    + `model ${JSON.stringify(call.model)}, prompt_tokens ${promptTokens}, context_window ${contextWindow})`);
  const message = contextWindowExceededMessage(contextWindow, promptTokens);
  noteGatewayFailure(grant.aiSessionId, message, 'context_window_exceeded');
  return { status: 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(gatewayErrorBody('invalid_request_error', message)) };
}

/**
 * #11396: persist a stated window under the offering of the wire model that
 * was SENT (a refusal fallback's rejection never lands on the primary). Only
 * dispatch grants carry observers. Best-effort: never throws into the turn.
 */
function observeContextWindow(grant: GatewayGrantRecord, model: string, contextWindow: number): void {
  const observer = grant.observers.get(model);
  if (!observer) return;
  try {
    recordObservedContextWindow({
      offeringId: observer.offeringId, partnerId: observer.partnerId, configVersion: grant.config.configVersion, contextWindow,
    });
  } catch (error) {
    console.warn(`[modelGateway] could not record an observed context window (grant ${grant.id}): ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

/**
 * #11393: the endpoint served a prompt it counted itself. A known observed
 * window below that is wrong; stop capping from it and clear the persisted
 * one. Only the endpoint's reported `prompt_tokens` counts, never the
 * gateway's estimate. Best-effort: never throws into the turn.
 */
function observeServedPrompt(grant: GatewayGrantRecord, model: string, windowKey: ContextWindowKey, usage: OaiUsage | null | undefined): void {
  try {
    const promptTokens = usage?.prompt_tokens;
    if (typeof promptTokens !== 'number') return;
    const known = grant.knownWindows.get(model) ?? null;
    if (!noteServedPrompt(windowKey, promptTokens, known) || !known) return;
    const observer = grant.observers.get(model);
    // Without its observed_at the clear could not tell the row it read from a
    // newer one stating the same value; the in-process disproof still applies.
    if (!observer || known.observedAt === undefined) return;
    clearDisprovenContextWindow({
      offeringId: observer.offeringId, partnerId: observer.partnerId, configVersion: grant.config.configVersion,
      disprovenWindow: known.window, observedAt: known.observedAt, servedPromptTokens: promptTokens,
    });
  } catch (error) {
    console.warn(`[modelGateway] could not note a served prompt (grant ${grant.id}): ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

/**
 * True when the endpoint refused the token-limit field itself, as newer OpenAI
 * models do with `max_tokens` (#13774).
 */
function rejectsLimitField(status: number, text: string, field: AiTokenLimitField): boolean {
  if (status !== 400) return false;
  try {
    const error = (JSON.parse(text) as { error?: { code?: unknown; param?: unknown } } | null)?.error;
    // `unknown_parameter` counts only for the newer field: it is how a remembered
    // one is refused by a server that has never heard of it.
    return error?.param === field && (error.code === 'unsupported_parameter'
      || (field === 'max_completion_tokens' && error.code === 'unknown_parameter'));
  } catch {
    return false;
  }
}

/**
 * First-level cache over the offering's persisted field (#13800): the limit
 * field each connection version and model was found to need.
 */
const limitFieldMemo = new Map<string, { field: AiTokenLimitField; unpersisted?: boolean }>();
const LIMIT_FIELD_MEMO_MAX_ENTRIES = 1_000;

export function __resetLimitFieldMemoForTests(): void {
  limitFieldMemo.clear();
}

function rememberLimitField(memoKey: string, field: AiTokenLimitField): void {
  if (limitFieldMemo.get(memoKey)?.field === field) return;
  if (!limitFieldMemo.has(memoKey) && limitFieldMemo.size >= LIMIT_FIELD_MEMO_MAX_ENTRIES) {
    limitFieldMemo.delete(limitFieldMemo.keys().next().value as string);
  }
  limitFieldMemo.set(memoKey, { field });
}

/** Persists a learned field; a failed write is marked so a later successful send writes it again. */
function persistLimitField(memoKey: string, key: TokenLimitFieldKey, field: AiTokenLimitField): void {
  const entry = limitFieldMemo.get(memoKey);
  if (entry) entry.unpersisted = false;
  recordTokenLimitField(key, field, () => {
    const current = limitFieldMemo.get(memoKey);
    if (current?.field === field) current.unpersisted = true;
  });
}

/**
 * Sends with the field this process or the offering row already knows, else
 * `max_tokens`. When the endpoint refuses that field, sends once more with the
 * other one, remembers it and persists it, so a wrong value corrects itself.
 * Endpoints that accept `max_tokens` never see a second request. `detail` is
 * the error text when the body was already read here (the caller must not read
 * it again).
 */
async function sendWithLimitField(
  grant: GatewayGrantRecord,
  call: UpstreamCallContext,
  key: TokenLimitFieldKey,
  maxTokens: number,
  sendWith: (maxTokens: number, field: AiTokenLimitField) => Promise<Response>,
): Promise<{ res: Response; detail: string | null }> {
  const memoKey = `${key.connectionId}:${key.configVersion}:${key.model}`;
  const known = limitFieldMemo.get(memoKey)?.field ?? await readTokenLimitField(key);
  const field = known ?? 'max_tokens';
  const first = await sendWith(maxTokens, field);
  if (first.ok) {
    rememberLimitField(memoKey, field);
    if (limitFieldMemo.get(memoKey)?.unpersisted) persistLimitField(memoKey, key, field);
    return { res: first, detail: null };
  }
  const detail = await readUpstreamErrorText(first, grant, GATEWAY_UPSTREAM_DETAIL_MAX);
  if (!rejectsLimitField(first.status, detail, field)) {
    if (known) rememberLimitField(memoKey, known);
    return { res: first, detail };
  }
  const other: AiTokenLimitField = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
  logUpstreamFailure(grant, call, `upstream rejected ${field} as unsupported; retrying once with ${other}`, first, '');
  const res = await sendWith(maxTokens, other);
  const retryDetail = res.ok ? null : await readUpstreamErrorText(res, grant, GATEWAY_UPSTREAM_DETAIL_MAX);
  if (retryDetail !== null && rejectsLimitField(res.status, retryDetail, other)) {
    // Both refused: nothing was learned.
    limitFieldMemo.delete(memoKey);
  } else {
    rememberLimitField(memoKey, other);
    persistLimitField(memoKey, key, other);
  }
  return { res, detail: retryDetail };
}

/**
 * True when the endpoint refused function tools because of the reasoning effort
 * (#14453): OpenAI's reasoning models accept Chat Completions function tools
 * only with `reasoning_effort: "none"`. The structured `param` is matched
 * first; the wording is a fallback for a refusal that carries no param.
 */
function refusesToolsForReasoning(status: number, text: string): boolean {
  if (status !== 400) return false;
  // A body cut at the detail cap no longer parses; the param is still readable.
  if (/"param"\s*:\s*"reasoning_effort"/.test(text)) return true;
  let message = '';
  try {
    const error = (JSON.parse(text) as { error?: { param?: unknown; message?: unknown } } | null)?.error;
    if (error?.param === 'reasoning_effort') return true;
    if (typeof error?.message === 'string') message = error.message;
  } catch {
    message = text;
  }
  return /function tools?/i.test(message) && /reasoning[_ ]effort/i.test(message);
}

/** The refusal is about function tools themselves, not only the effort value (a refused `none` is another matter). */
function namesFunctionTools(text: string): boolean {
  return /function tools?/i.test(text);
}

/** Prefixed to a refusal that survived the `none` retry; the settings page turns it into a translated hint. */
export const RESPONSES_API_REQUIRED_MARKER = '[responses_api_required]';

/** Connection version and model that were found to need `reasoning_effort: "none"` for function tools. */
const reasoningNoneMemo = new Set<string>();
const REASONING_MEMO_MAX_ENTRIES = 1_000;

export function __resetReasoningMemoForTests(): void {
  reasoningNoneMemo.clear();
}

function rememberReasoningNone(memoKey: string): void {
  if (reasoningNoneMemo.has(memoKey)) return;
  if (reasoningNoneMemo.size >= REASONING_MEMO_MAX_ENTRIES) {
    reasoningNoneMemo.delete(reasoningNoneMemo.values().next().value as string);
  }
  reasoningNoneMemo.add(memoKey);
}

async function messages(body: Buffer, grant: GatewayGrantRecord, signal: AbortSignal): Promise<GatewayResponse> {
  const parsed = parseJson(body) as { model?: unknown };
  const model = assertBoundModel(grant, parsed.model);
  if (grant.config.kind !== 'openai_compatible') throw new Error('openai adapter on a non-openai grant');
  const translated = translateMessagesRequest(parsed, model, { compactSchemas: grant.compactSchemas });
  // #11395: a compacted request is estimated from what is actually sent (its
  // advertised schemas shrank); the `full` exposure keeps today's estimate of
  // the SDK payload, so its window planning is unchanged.
  const promptTokensEstimate = estimateInputTokens(grant.compactSchemas ? translated.body : parsed);
  const call: UpstreamCallContext = { model, stream: translated.stream, startedAt: Date.now(), promptTokensEstimate };
  const windowKey = { connectionId: grant.config.connectionId, configVersion: grant.config.configVersion, model };
  // #11396: the offering's known window (override / discovered / persisted
  // observation) seeds the plan, so a fresh process caps up front.
  const plan = planRequest(windowKey, translated.maxTokens, call.promptTokensEstimate, grant.knownWindows.get(model) ?? null);
  const learned = (reported: ReportedContextLimit): void => {
    rememberContextLimit(windowKey, reported, call.promptTokensEstimate);
    observeContextWindow(grant, model, reported.contextWindow);
  };
  if (plan.kind === 'too_large') return contextWindowRefusal(grant, call, plan.contextWindow, plan.promptTokens);
  // #14453: only a request that offers tools can be refused for reasoning effort.
  const hasTools = Array.isArray(translated.body.tools) && translated.body.tools.length > 0;
  const reasoningKey = `${windowKey.connectionId}:${windowKey.configVersion}:${model}`;
  let reasoningNone = hasTools && reasoningNoneMemo.has(reasoningKey);
  const sendWith = (maxTokens: number, field: AiTokenLimitField): Promise<Response> => {
    const { max_tokens: _legacy, ...rest } = translated.body;
    return forwardUpstream(grant, {
      url: joinByoUrl(grant.config.baseUrl, 'chat/completions'),
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: translated.stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify({ ...rest, [field]: maxTokens, ...(reasoningNone ? { reasoning_effort: 'none' } : {}) }),
      stream: translated.stream,
    }, signal);
  };
  const send = async (maxTokens: number): Promise<{ res: Response; detail: string | null }> => {
    const sent = await sendWithLimitField(grant, call, windowKey, maxTokens, sendWith);
    if (sent.res.ok || !hasTools || sent.detail === null || !refusesToolsForReasoning(sent.res.status, sent.detail)) return sent;
    if (reasoningNone) {
      // Refused even though `none` was sent (a stale memo, or a model that cannot do tools here).
      reasoningNoneMemo.delete(reasoningKey);
      reasoningNone = false;
      return { res: sent.res, detail: namesFunctionTools(sent.detail) ? `${RESPONSES_API_REQUIRED_MARKER} ${sent.detail}` : sent.detail };
    }
    logUpstreamFailure(grant, call, 'upstream refused function tools for its reasoning effort; retrying once with reasoning_effort "none"', sent.res, shortDetail(grant, sent.detail));
    reasoningNone = true;
    const retried = await sendWithLimitField(grant, call, windowKey, maxTokens, sendWith);
    if (retried.res.ok) {
      console.info(`[modelGateway] function tools sent with reasoning_effort "none" (grant ${grant.id}, connection ${grant.config.connectionId}, model ${JSON.stringify(model)})`);
      rememberReasoningNone(reasoningKey);
      return retried;
    }
    reasoningNone = false;
    const retryDetail = retried.detail ?? '';
    if (refusesToolsForReasoning(retried.res.status, retryDetail) && namesFunctionTools(retryDetail)) {
      return { res: retried.res, detail: `${RESPONSES_API_REQUIRED_MARKER} ${retryDetail}` };
    }
    // The retry failed for another reason: keep the first refusal visible too.
    return { res: retried.res, detail: `${retryDetail} (first refusal: ${scrubSecrets(sent.detail, [grant.credential.secret], 500)})` };
  };
  const firstSent = await send(plan.maxTokens);
  let res = firstSent.res;
  if (!res.ok) {
    const detail = firstSent.detail ?? await readUpstreamErrorText(res, grant, GATEWAY_UPSTREAM_DETAIL_MAX);
    const reported = parseContextLimitRejection(res.status, detail, plan.maxTokens);
    if (!reported) return upstreamError(res, grant, call, detail);
    learned(reported);
    const next = planAfterRejection(reported, plan.maxTokens, call.promptTokensEstimate);
    if (next.kind === 'too_large') return contextWindowRefusal(grant, call, next.contextWindow, next.promptTokens);
    if (next.kind === 'surface') return upstreamError(res, grant, call, detail);
    logUpstreamFailure(grant, call, `upstream rejected max_tokens ${plan.maxTokens} for its context window; retrying once with ${next.maxTokens}`,
      res, shortDetail(grant, detail));
    const retrySent = await send(next.maxTokens);
    res = retrySent.res;
    if (!res.ok) {
      const retryDetail = retrySent.detail ?? await readUpstreamErrorText(res, grant, GATEWAY_UPSTREAM_DETAIL_MAX);
      const again = parseContextLimitRejection(res.status, retryDetail, next.maxTokens);
      if (!again) return upstreamError(res, grant, call, retryDetail);
      learned(again);
      return contextWindowRefusal(grant, call, again.contextWindow, again.promptTokens ?? call.promptTokensEstimate);
    }
  }
  if (!translated.stream) {
    let payload: unknown;
    try { payload = await res.json(); } catch {
      throw new GatewayError(502, 'api_error', 'upstream_malformed', 'The endpoint returned malformed JSON.');
    }
    const answer = translateChatResponse(payload, {
      model, tools: translated.tools, estimatedInputTokens: call.promptTokensEstimate, aiSessionId: grant.aiSessionId,
    });
    observeServedPrompt(grant, model, windowKey, (payload as { usage?: OaiUsage | null } | null)?.usage);
    return json(200, answer);
  }
  if (!res.body) throw new GatewayError(502, 'api_error', 'upstream_malformed', 'The endpoint returned an empty stream.');
  if (!isEventStream(res.headers.get('content-type'))) {
    // A JSON answer or an HTML error page is not SSE; reading it as one would end
    // as an empty "complete" message. Drain a bounded prefix, drop the rest.
    const contentType = (res.headers.get('content-type') ?? 'none').slice(0, 100);
    const detail = await readUpstreamErrorText(res, grant);
    logUpstreamFailure(grant, call, `upstream did not stream its answer (content_type ${JSON.stringify(contentType)})`, res, detail);
    throw new GatewayError(502, 'api_error', 'upstream_not_streamed', 'The endpoint did not stream its answer.');
  }
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    body: translateChatStream(res.body as unknown as AsyncIterable<Uint8Array>, {
      model, tools: translated.tools, messageId: genMessageId(), estimatedInputTokens: call.promptTokensEstimate,
      grantId: grant.id, connectionId: grant.config.connectionId, aiSessionId: grant.aiSessionId, secrets: [grant.credential.secret],
      onFailure: (message) => noteGatewayFailure(grant.aiSessionId, message),
      onUsage: (usage) => observeServedPrompt(grant, model, windowKey, usage),
    }),
  };
}

export const openAiCompatibleAdapter: GatewayAdapter = {
  kind: 'openai_compatible',
  dialect: 'anthropic',
  async handle(req, grant) {
    const path = req.path.replace(/\/+$/, '');
    if (req.method === 'POST' && path === '/v1/messages') return messages(req.body, grant, req.signal);
    if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
      const parsed = parseJson(req.body) as { model?: unknown };
      assertBoundModel(grant, parsed.model);
      return json(200, { input_tokens: estimateInputTokens(parsed) });
    }
    if (req.method === 'GET' && path === '/v1/models') {
      const data = [...grant.wireModels].map((id) => ({ type: 'model', id, display_name: id, created_at: '1970-01-01T00:00:00Z' }));
      return json(200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
    }
    throw new GatewayError(404, 'not_found_error', 'gateway_not_found', 'Not found.');
  },
  sdkChildEnv({ gatewayBaseUrl, wireModel }) {
    return {
      ANTHROPIC_BASE_URL: gatewayBaseUrl,
      ANTHROPIC_API_KEY: GATEWAY_PLACEHOLDER_KEY,
      ANTHROPIC_DEFAULT_OPUS_MODEL: wireModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: wireModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: wireModel,
      ANTHROPIC_DEFAULT_FABLE_MODEL: wireModel,
      ANTHROPIC_SMALL_FAST_MODEL: wireModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
      DISABLE_PROMPT_CACHING: '1',
    };
  },
};

registerGatewayAdapter(openAiCompatibleAdapter);
