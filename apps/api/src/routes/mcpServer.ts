/**
 * MCP Server Routes
 *
 * Exposes Breeze as an MCP (Model Context Protocol) server for external
 * Claude clients (Claude Desktop, Cursor, etc.).
 *
 * Transport: SSE (server→client) + HTTP POST (client→server)
 * Auth: API Key with ai:* scopes
 *
 * MCP JSON-RPC methods:
 *   - initialize
 *   - tools/list
 *   - tools/call
 *   - resources/list
 *   - resources/read
 *   - prompts/list
 *   - prompts/get
 */

import { createHash, randomBytes } from 'node:crypto';
import { Hono, type Context, type Next } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { breezeRegion, MCP_OAUTH_ENABLED, OAUTH_ISSUER } from '../config/env';
import { apiKeyAuthMiddleware, requireApiKeyScope } from '../middleware/apiKeyAuth';
import { isPartnerServicePrincipalKeyFormat } from '../services/partnerServicePrincipalCredential';
import { conversionSummarySql } from '../services/flows/conversion/ledger';
import { partnerServicePrincipalMcpAuthMiddleware } from '../middleware/partnerServicePrincipalMcpAuth';
import { bearerTokenAuthMiddleware, filterBlockedOAuthClientOrgIds } from '../middleware/bearerTokenAuth';
import { getToolDefinitions, executeTool, getToolTier, getToolDomain, getToolSearchHint, aiTools, toolManagesDbContext } from '../services/aiTools';
import { unattendedNoteWriteContext } from '../services/deviceNoteBounds';
import { isTopologyAiToolName } from '../services/topology/aiToolGate';
import { isNetworkIsolationCommand } from '../services/networkIsolation/bypass';
import { loadProposalGuardrailContextForCaller, mcpUnattendedProposalDecision } from '../services/scriptProposals';
import type { ToolExecutionContext } from '../services/toolExecutionContext';
import { type GuardrailContext, checkGuardrails, checkToolPermission, checkToolRateLimit, checkPermissionRequirement, checkPermissionRequirements, isReadOnlyResolution, TIER1_ACTIONS, TIER2_ACTIONS, TIER3_ACTIONS, TOOL_ACTION_INPUT_KEYS } from '../services/aiGuardrails';
import { isTenantToolName } from '@breeze/shared/validators';
import type { TenantToolDescriptor } from '../services/toolSources/resolver';
import { MCP_SKIP_AMBIENT_DB_CONTEXT_KEY } from '../middleware/mcpTenantToolSelfManagedContext';
import { tenantToolPermissionRequirement, checkTenantToolRateLimit } from '../services/toolSources/guardrails';
import { db, runOutsideDbContext } from '../db';
import { readWithPartnerAxisVisibility } from '../db/partnerAxisRead';
import { devices, alerts, scripts, automations, partners, organizations } from '../db/schema';
import { eq, and, asc, desc, inArray, isNull, or, getTableColumns, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { AuthContext } from '../middleware/auth';
import { buildAuthFromApiKey, isExecuteToolAllowedInProd, shouldRequireExecuteAdminInProd, type McpApiKeyContext } from '../services/mcpPrincipalAuth';
import { resolveServerUrl } from '../services/recoveryBootstrap';
import { resolveSiteAllowedDeviceIds, deviceSiteDenied } from '../services/aiToolsSiteScope';
import { alertSiteScopeByDeviceIds } from './alerts/helpers';
import { writeAuditEvent } from '../services/auditEvents';
import { compactToolResultForChat, redactAiToolOutputText } from '../services/aiToolOutput';
import { redactToolOutputFields } from '../services/logRedaction';
import { sanitizeThrownToolError } from '../services/aiToolErrors';
import { callerRefusal } from '../services/callerVerification/refusal';
import { resolveDeprecatedToolAlias } from '../services/aiToolAliases';
import { buildMcpServerInstructions, listMcpPrompts, getMcpPrompt, hasMcpPrompt, type McpProgressiveGuidance } from '../services/mcpGuidance';
import {
  MCP_TOOL_LIST_HEADER,
  MCP_TOOL_LIST_META_KEY,
  mcpToolListDefault,
  parseStoredMcpToolListMode,
  readRequestedToolListMode,
  resolveMcpToolListMode,
  type ResolvedMcpToolListMode,
} from '../services/mcpToolListMode';
import { API_VERSION } from '../version';
import { buildMcpToolPresentation } from '../services/mcpToolPresentation';
import {
  boundDeniedName,
  buildDomainNotGrantedError,
  isDomainGranted,
  isMcpToolGranted,
  MCP_TENANT_TOOL_DOMAIN,
  mcpResourceDomain,
  mcpToolDomain,
  parseStoredMcpDomains,
  type McpDomainGrant,
} from '../services/mcpDomains';
import { AI_TOOL_DOMAINS, isAiToolDomain, type AiToolDomain } from '@breeze/shared';
import { isAlwaysLoadedToolName, MCP_GET_TOOL_DETAILS_TOOL_NAME, MCP_META_TOOL_NAMES, MCP_SEARCH_TOOLS_TOOL_NAME, MCP_WHOAMI_TOOL_NAME } from '../services/aiToolNames';
import { handleGetToolDetails, handleSearchTools, MCP_META_TOOL_LIST_ENTRIES, unwrapCallToolRequest, type McpCatalogSource, type McpToolListEntry } from '../services/mcpMetaTools';
import { isToolEnvGatedOff } from '../services/aiToolEnvGates';
import { isFlowToolName } from '../services/flows/toolNames';
import { callMcpFlowTool, listMcpFlowTools } from '../services/flows/mcpFlowTools';
import { buildWhoamiResult, MCP_WHOAMI_TOOL_LIST_ENTRY } from '../services/mcpWhoami';
import { applyInsufficientScopeChallenge, buildBearerChallenge } from '../services/mcpAuthChallenge';
import { isMfaGatedToolAction, isToolWhollyMfaGated, mfaGateRefusesCaller, mfaGatedActionsForTool } from '../services/aiToolMfaGate';
import {
  canManagePartnerWidePolicies,
  PARTNER_SCOPE_REQUIRED_OVER_MCP_MESSAGE,
  partnerScopeGateRefusesTool,
  partnerWideGateRefusesCall,
  partnerWideGateRefusesTool,
  partnerWideOverMcpRefusalMessage,
  PARTNER_WIDE_UNAVAILABLE_OVER_MCP_MESSAGE,
} from '../services/partnerWideAccess';
import { mcpAppBaseUrl, mcpApprovalWaitMs, mcpApprovalWaitsPerPrincipal, mcpMessageRateLimitPerMinute, mcpTaskPendingPollIntervalMs, mcpTaskPollIntervalMs, mcpTaskTtlGraceMs, mcpTasksEffective, mcpTier3IntentsEnabled } from '../services/mcpIntentConfig';
import { mcpAppsEnabled, mcpAppsServerExtensions } from '../services/mcpAppsConfig';
import {
  NO_MCP_CLIENT_EXTENSIONS,
  parseMcpClientExtensions,
  readLegacySessionExtensions,
  toLegacyClientExtensions,
  writeLegacySessionExtensions,
  type McpClientExtensions,
} from '../services/mcpClientExtensions';
import { MCP_TASK_ID_MAX_CHARS, MCP_TASK_NOT_FOUND, buildCreateTaskResult, buildTasksExtensionRequiredData, toMcpTask, type McpTask, type McpTaskIntentRow } from '../services/mcpTasks';
import {
  MCP_APPS,
  findMcpAppByTool,
  findMcpAppByUri,
  isMcpAppAvailable,
  mcpAppResourceContents,
  mcpAppToolMeta,
  type McpAppDefinition,
} from '../services/mcpApps/registry';
import { mcpRequestStateKey, openMcpRequestState, sealMcpRequestState } from '../services/mcpRequestState';
import { canonicalizeArguments, computeArgumentDigest } from '@breeze/shared/canonicalize';
import { isMcpIntentEligible, mcpOriginRef, type McpIntentIneligibleReason } from '../services/mcpIntentEligibility';
import type * as McpIntentCreation from '../services/mcpIntentCreation';
import {
  buildApprovalInputRequiredResult,
  buildPendingApprovalResult,
  buildTerminalActionResult,
  MCP_CANCEL_ACTION_TOOL_LIST_ENTRY,
  MCP_CANCEL_ACTION_TOOL_NAME,
  MCP_GET_ACTION_STATUS_TOOL_LIST_ENTRY,
  MCP_GET_ACTION_STATUS_TOOL_NAME,
  toMcpActionStatus,
  type McpActionStatus,
} from '../services/mcpActionStatus';
import { computeToolsListCatalogFingerprint, decodeToolsListCursor, encodeToolsListCursor, isModernMcpProtocolVersion, mcpStatelessEnabled, mcpToolsListPageSize, negotiateMcpProtocolVersion, parseMcpProtocolVersionHeader, type McpProtocolVersion } from '../services/mcpProtocol';
import { MCP_CAPABILITY_REQUIRED, classifyMcpRequest, validateJsonRpcEnvelope, type McpRejection, type ModernRequestMeta } from '../services/mcpModernEnvelope';
import { buildDiscoverResult, decorateModernResult, recordMcpEraRejection, resolveMcpHttpStatus } from '../services/mcpModernResult';
import { buildMcpRequestCorrelation, correlationAuditDetails, type McpRequestCorrelation } from '../services/mcpRequestCorrelation';
import { requestAuditSink, runMcpTier3Lifecycle, writeMcpToolAuditEvent, type McpTier3ExecutionOutcome } from '../services/mcpTier3Lifecycle';
import { checkMcpOrigin } from '../services/corsPolicy';
import { type McpToolExecutionLedgerHandle } from '../services/mcpToolExecutionLedger';
import { McpExecutionOrgError, mcpExecutionOrgRpcError, resolveMcpExecutionContext, resolveMcpExecutionOrgId } from './mcpExecutionOrg';
import { getRedis } from '../services/redis';
import {
  forgetSseSessionOwner, recordSseSessionOwner, findSseSessionHeldElsewhere, SSE_KEEPALIVE_INTERVAL_MS,
} from '../services/mcpSseSessionOwner';
import { rateLimiter } from '../services/rate-limit';
import { getTrustedClientIp } from '../services/clientIp';
import { enforceIpAllowlist, IP_NOT_ALLOWED_BODY, isBlocked } from '../services/ipAllowlist';
import { captureException, captureMessage } from '../services/sentry';
import type { BootstrapTool } from '../modules/mcpInvites/types';
import { BootstrapError } from '../modules/mcpInvites/types';
import { canonicalPrincipalRef, parseUnattendedPrincipals } from '../services/mcpUnattendedPrincipals';

import { notHiddenOrgType } from '../services/unassignedPool/visibility';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
export const mcpServerRoutes = new Hono();

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Operator opt-in (default: nobody): MCP_UNATTENDED_TIER3_PRINCIPALS names the
 * specific principals for which the MCP interactive-approval gate is lifted,
 * so core-registry Tier 3 tools/actions (and MCP_APPROVAL_REQUIRED_EXTRA_TOOLS,
 * floored to Tier 3) are listed and callable without a human approval step.
 * Comma-separated entries: `api_key:<api key id>`,
 * `oauth_client_user:<OAuth client_id>/<user id>` or
 * `partner_sp:<partner service principal id>`. A public/DCR client_id is
 * shared by every user and partner that consents to it, so OAuth entries bind
 * the client AND the signed-in user (the token's signed `sub`); a client_id
 * alone is never accepted. Every other principal keeps the default
 * approval-only deny. Only Tier 3 is lifted; Tier 4 stays denied. Bootstrap
 * (onboarding) and tenant (BYO MCP) tools stay approval-only (tenant tools
 * run outside the Tier 3 ledger lifecycle). ai:execute, ai:execute_admin
 * (production), MCP_EXECUTE_TOOL_ALLOWLIST (production), product RBAC,
 * per-tool rate limits, the Tier 3 execution ledger and the audit log still
 * apply. Read per call so the gate cannot be latched on by module load order.
 */
function mcpPrincipalRef(apiKey: McpApiKeyContext | undefined | null): string | null {
  if (!apiKey) return null;
  // A partner service principal is named by its PRINCIPAL id, never its key
  // id: rotation keeps the opt-in, and its key ids live in a different table
  // from api_keys, so an `api_key:` entry can never match one.
  if (apiKey.partnerServicePrincipalId) {
    return canonicalPrincipalRef('partner_sp', apiKey.partnerServicePrincipalId);
  }
  if (apiKey.oauthClientId) {
    return apiKey.createdBy ? canonicalPrincipalRef('oauth_client_user', apiKey.oauthClientId, apiKey.createdBy) : null;
  }
  // OAuth bearers use a synthetic `oauth:<jti>` id; never treat it as a key id.
  if (apiKey.oauthGrantId || apiKey.id.startsWith('oauth:')) return null;
  return canonicalPrincipalRef('api_key', apiKey.id);
}

function isUnattendedTier3PrincipalOverMcp(apiKey: McpApiKeyContext | undefined | null): boolean {
  const ref = mcpPrincipalRef(apiKey);
  if (!ref) return false;
  // Same parser as the boot warning (config/validate.ts), so the log and the gate agree.
  return parseUnattendedPrincipals(process.env.MCP_UNATTENDED_TIER3_PRINCIPALS).principals.has(ref);
}

const MCP_MESSAGE_MAX_BODY_BYTES = envInt('MCP_MESSAGE_MAX_BODY_BYTES', 64 * 1024);

function setWwwAuthenticate(c: Context) {
  if (!MCP_OAUTH_ENABLED) return;
  // B-W02 (#6156, D-B7): the challenge also names the mcp scopes.
  c.header('WWW-Authenticate', buildBearerChallenge());
}

function requestIp(c: Context | undefined): string | null {
  if (!c) return null;
  const ip = getTrustedClientIp(c, c.env?.incoming?.socket?.remoteAddress ?? 'unknown');
  return ip === 'unknown' ? null : ip;
}

async function readJsonRpcBodyWithLimit(
  req: Request,
  options: { clone: boolean },
): Promise<{ body?: unknown; tooLarge?: true; parseError?: true }> {
  const contentLength = req.headers.get('content-length');
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > MCP_MESSAGE_MAX_BODY_BYTES) {
      return { tooLarge: true };
    }
  }

  const source = options.clone ? req.clone() : req;
  if (!source.body) {
    return { parseError: true };
  }

  const reader = source.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let raw = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > MCP_MESSAGE_MAX_BODY_BYTES) {
        return { tooLarge: true };
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } finally {
    reader.releaseLock();
  }

  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { parseError: true };
  }
}

/**
 * Cheap, side-effect-free predicate: does this request's body already look
 * like a `tools/call` against a tenant tool or a self-managed core action? Used only to decide
 * whether the auth middleware may skip opening the ambient per-request DB
 * transaction — see MCP_SKIP_AMBIENT_DB_CONTEXT_KEY's doc comment.
 *
 * Reads the body via a CLONED request (`{ clone: true }`), so the original
 * stream is untouched for `preflightMcpRequest`'s real parse later. Any
 * failure (no body, wrong method, oversized, malformed JSON) is a safe false
 * negative: the request just keeps today's ambient-context behavior.
 */
export async function __isMcpTenantToolCallRequestForTests(c: Context): Promise<boolean> {
  return isMcpTenantToolCallRequest(c);
}

async function isMcpTenantToolCallRequest(c: Context): Promise<boolean> {
  if (c.req.method !== 'POST') return false;
  try {
    const parsed = await readJsonRpcBodyWithLimit(c.req.raw, { clone: true });
    if (parsed.tooLarge || parsed.parseError || !parsed.body || typeof parsed.body !== 'object') {
      return false;
    }
    const body = parsed.body as { method?: unknown; params?: unknown };
    if (body.method !== 'tools/call') return false;
    const outer = body.params !== null && typeof body.params === 'object' && !Array.isArray(body.params)
      ? body.params as Record<string, unknown>
      : undefined;
    // #12427: call_tool is unwrapped here exactly as handleJsonRpc unwraps it,
    // so a wrapped tenant or self-managed call leaves the ambient transaction
    // the same way a direct one does. A malformed wrapper is a safe false.
    const unwrapped = unwrapCallToolRequest(outer);
    if ('invalid' in unwrapped) return false;
    const params = unwrapped.params;
    const name = params?.name;
    if (typeof name !== 'string') return false;
    // Also true for a flow tool (`flow__<slug>` has the tenant shape), on
    // purpose: handleFlowToolCall's reads and the run insert open their own
    // system contexts, exactly like the tenant path (W5 PR C, #5220).
    if (isTenantToolName(name)) return true;
    const input = params?.arguments;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    return toolManagesDbContext(aiTools.get(resolveDeprecatedToolAlias(name)), input as Record<string, unknown>);
  } catch {
    return false;
  }
}

// ============================================
// Bootstrap module (authenticated tools only)
// ============================================

type BootstrapModule = { unauthTools: BootstrapTool<any, any>[]; authTools: BootstrapTool<any, any>[] };
let bootstrapModule: BootstrapModule | null = null;

async function loadBootstrapModuleInternal(): Promise<BootstrapModule> {
  const mod = await import('../modules/mcpInvites');
  return mod.initMcpBootstrap();
}

/**
 * Initialize the bootstrap module. Called from `apps/api/src/index.ts` during
 * startup. After Phase 3, the bootstrap module only contains auth tools
 * (send_deployment_invites, configure_defaults); the three unauth tools and
 * the IS_HOSTED flag-gate are gone.
 */
export async function initMcpBootstrapForStartup(): Promise<BootstrapModule | null> {
  bootstrapModule = await loadBootstrapModuleInternal();
  return bootstrapModule;
}

// Exposed for tests to force-load the module after vi.mock registration.
export async function __loadMcpBootstrapForTests(): Promise<BootstrapModule | null> {
  bootstrapModule = await loadBootstrapModuleInternal();
  return bootstrapModule;
}

/**
 * Convert a bootstrap tool's zod input schema to JSON Schema for `tools/list`,
 * using zod 4's native `z.toJSONSchema` with input semantics (a field carrying
 * a `.default()` is optional for the caller, so it stays out of `required`).
 *
 * The previous hand-rolled converter switched on `schema._def.typeName`, which
 * zod 4 removed — so every schema fell through to `{}`, an inputSchema with no
 * `type`. MCP clients reject that, and one bad tool schema fails the WHOLE
 * `tools/list` (Claude Code showed "fetching tools failed", 0 tools loaded).
 *
 * `$schema` is stripped: an MCP inputSchema is an embedded schema object, not a
 * standalone JSON Schema document.
 */
function zodToJsonSchema(schema: z.ZodSchema<any>): Record<string, unknown> {
  const { $schema: _dropped, ...jsonSchema } = z.toJSONSchema(schema, {
    io: 'input',
  }) as Record<string, unknown>;
  return jsonSchema;
}

/**
 * MCP auth middleware.
 *
 * All callers must provide either an `Authorization: Bearer <token>` header
 * (OAuth 2.1 flow, when MCP_OAUTH_ENABLED) or an `X-API-Key` header.
 * Unauthenticated callers receive 401 + WWW-Authenticate.
 *
 * The bootstrap unauth carve-out (IS_HOSTED flag + create_tenant /
 * verify_tenant / attach_payment_method) was removed in Phase 3. The new
 * account-creation path is OAuth Create Account → /auth/register-partner.
 */
async function mcpAuthMiddleware(c: Context, next: Next) {
  // See MCP_SKIP_AMBIENT_DB_CONTEXT_KEY's doc comment: a cheap, side-effect-free
  // peek at the JSON-RPC body decides whether the auth middlewares below may
  // skip opening the ambient per-request DB transaction. Set unconditionally
  // (false for requests outside these explicit opt-ins) so the two middlewares
  // never fall back to a stale value from a prior request.
  c.set(MCP_SKIP_AMBIENT_DB_CONTEXT_KEY, await isMcpTenantToolCallRequest(c));

  const authHeader = c.req.header('Authorization') ?? '';
  const hasBearer = MCP_OAUTH_ENABLED && authHeader.startsWith('Bearer ');
  if (hasBearer) {
    return bearerTokenAuthMiddleware(c, next);
  }

  const apiKeyHeader = c.req.header('X-API-Key');
  if (apiKeyHeader) {
    // A partner service principal key (exact `brz_sp_` + 43 shape) is
    // partner-scoped; only principals granted an MCP (ai:*) scope get in.
    if (isPartnerServicePrincipalKeyFormat(apiKeyHeader)) {
      return partnerServicePrincipalMcpAuthMiddleware(c, next);
    }
    return apiKeyAuthMiddleware(c, next);
  }

  setWwwAuthenticate(c);
  return c.json(
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Missing X-API-Key header' } },
    401,
  );
}

/** Context key: the principal whose HTTP+SSE stream a live other process holds for this session id, or null. */
const SSE_OWNER_ELSEWHERE_KEY = 'mcpSseOwnerElsewhere';

// Ahead of authentication, which opens the request's database transaction: no
// transaction waits for Redis. The answer is used only after authentication,
// and only when it names the authenticated principal.
mcpServerRoutes.use('/message', async (c: Context, next: Next) => {
  const sessionId = c.req.query('sessionId');
  if (sessionId && !sseSessionQueues.has(sessionId)) {
    c.set(SSE_OWNER_ELSEWHERE_KEY, await findSseSessionHeldElsewhere(sessionId));
  }
  await next();
});

// All MCP routes require authentication.
mcpServerRoutes.use('*', mcpAuthMiddleware);

// ============================================
// Types
// ============================================

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type McpApiKeyWithAuthFields = McpApiKeyContext & {
  scopes: string[];
  name: string;
  createdBy: string;
  // SR2-15: 'human' (default, or absent for OAuth-bearer callers) | 'service'.
  // Set by apiKeyAuthMiddleware's `c.set('apiKey', ...)` for X-API-Key
  // callers; OAuth bearer tokens never carry it (they're always human) so
  // buildAuthFromApiKey treats an absent/undefined value as 'human'.
  principalType?: string;
  principalId?: string | null;
};

function buildMcpAuditAction(method: string): string {
  const normalized = method
    .toLowerCase()
    .replace(/[^a-z0-9/_.-]/g, '')
    .replace(/\//g, '.');
  return `mcp.${normalized || 'unknown'}`.slice(0, 100);
}

// ============================================
// SSE Transport — long-lived connection
// ============================================

// Active SSE sessions: sessionId → session data (queue, owner, TTL)
const MAX_SSE_SESSIONS = 100;
const MAX_SSE_SESSIONS_PER_KEY = envInt('MCP_MAX_SSE_SESSIONS_PER_KEY', 5);
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Per-tool rate-limit bucket identity. A partner service principal borrows its
 * owner as `auth.user` for RBAC only; it gets its own bucket so one principal
 * cannot exhaust another principal's, or its owner's own sessions', budget.
 */
function toolRateLimitIdentity(auth: AuthContext): string {
  return auth.principal.kind === 'api_key' && auth.principal.partnerServicePrincipalId
    ? `partner_sp:${auth.principal.partnerServicePrincipalId}`
    : auth.user.id;
}

function mcpPrincipalKey(apiKey: {
  id: string;
  oauthGrantId?: string | null;
  partnerServicePrincipalId?: string | null;
}): string {
  if (apiKey.oauthGrantId) return `oauth-grant:${apiKey.oauthGrantId}`;
  if (apiKey.partnerServicePrincipalId) return `partner-sp-key:${apiKey.id}`;
  return apiKey.id;
}

const sseSessionQueues = new Map<string, { queue: Array<JsonRpcResponse>; principalKey: string; createdAt: number }>();

/**
 * B-W03 (#6157, D-B22): the 2024-11-05 HTTP+SSE transport (`GET /sse` +
 * `POST /message`) is announced for removal. Deprecated by the spec since
 * protocol 2025-03-26 (RFC 9745 `@<epoch>`); the Sunset (RFC 8594) is
 * PROVISIONAL — recompute at release as the latest of release+90d,
 * SEP-2596 Final+3 months, and this date. Legacy *Streamable HTTP*
 * (`POST /sse`) is not deprecated and gets neither header.
 */
export const MCP_HTTP_SSE_DEPRECATION = '@1742947200';
export const MCP_HTTP_SSE_SUNSET = 'Sun, 31 Jan 2027 23:59:59 GMT';

function setHttpSseDeprecationHeaders(c: Context): void {
  c.header('Deprecation', MCP_HTTP_SSE_DEPRECATION);
  c.header('Sunset', MCP_HTTP_SSE_SUNSET);
}

mcpServerRoutes.get(
  '/sse',
  requireApiKeyScope('ai:read'),
  async (c) => {
    setHttpSseDeprecationHeaders(c);
    checkMcpOrigin(c, 'legacy');
    const apiKey = c.get('apiKey') as McpApiKeyWithAuthFields;
    const principalKey = mcpPrincipalKey(apiKey);

    // Rate limit SSE connections in production
    if (process.env.NODE_ENV === 'production') {
      const redis = getRedis();
      if (!redis) {
        return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Service temporarily unavailable' } }, 503);
      }
      const limit = envInt('MCP_SSE_RATE_LIMIT_PER_MINUTE', 30);
      const rate = await rateLimiter(redis, `mcp:sse:${principalKey}`, limit, 60);
      if (!rate.allowed) {
        const retryAfter = Math.max(1, Math.ceil((rate.resetAt.getTime() - Date.now()) / 1000));
        c.header('Retry-After', String(retryAfter));
        return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limit exceeded' } }, 429);
      }
    }

    // Cleanup stale sessions
    const now = Date.now();
    for (const [id, session] of sseSessionQueues) {
      if (now - session.createdAt > SESSION_TTL_MS) {
        sseSessionQueues.delete(id);
      }
    }

    // Enforce max sessions limit
    if (sseSessionQueues.size >= MAX_SSE_SESSIONS) {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many active MCP sessions' } }, 503);
    }

    // Enforce per-API-key session cap to reduce blast radius of a single leaked key.
    const perKeyCount = Array.from(sseSessionQueues.values()).filter((s) => s.principalKey === principalKey).length;
    if (perKeyCount >= MAX_SSE_SESSIONS_PER_KEY) {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many active MCP sessions for this API key' } }, 429);
    }

    const sessionId = crypto.randomUUID();

    // Initialize queue for this session with ownership info
    sseSessionQueues.set(sessionId, { queue: [], principalKey, createdAt: Date.now() });

    // D-B22: count usage at stream establishment — an idle legacy client
    // never reaches dispatch, so per-request rows alone would miss it. The
    // removal gate is 30 consecutive days of zero of these rows.
    // No AuthContext is built for the stream itself, so an OAuth client's
    // organization blocks are applied to the default here: a blocking
    // organization is never the attribution org (the row keeps its partner).
    const defaultAuditOrgId = apiKey.orgId ?? (apiKey.partnerId ? await resolveDefaultOrgId(apiKey.partnerId) : null);
    const openAuditOrgId = defaultAuditOrgId && !apiKey.orgId && apiKey.oauthClientId
      ? (await filterBlockedOAuthClientOrgIds([defaultAuditOrgId], apiKey.oauthClientId))[0] ?? null
      : defaultAuditOrgId;
    writeAuditEvent(c, {
      orgId: openAuditOrgId,
      // Explicit: this route runs no auth-context middleware, so the audit
      // writer could not derive the partner, and a partner-scoped key whose
      // default org fails to resolve would otherwise write an unattributed row.
      partnerId: apiKey.partnerId ?? null,
      actorType: 'api_key',
      actorId: apiKey.id,
      action: 'mcp.transport.http_sse.open',
      resourceType: 'mcp_transport',
      resourceId: sessionId,
      details: { transport: 'http_sse', principalKey, sunset: MCP_HTTP_SSE_SUNSET },
      result: 'success',
    });

    return streamSSE(c, async (stream) => {
      let alive = true;
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        alive = false;
        sseSessionQueues.delete(sessionId);
        forgetSseSessionOwner(sessionId);
        if (keepalive) {
          clearInterval(keepalive);
          keepalive = undefined;
        }
      };
      stream.onAbort(cleanup);

      // Before the endpoint event, so a POST cannot arrive ahead of the record,
      // and in the stream callback, so no request transaction waits for Redis.
      await recordSseSessionOwner(sessionId, principalKey);

      // Send endpoint event so client knows where to POST messages.
      //
      // The scheme/host come from the configured public base URL
      // (BREEZE_SERVER / PUBLIC_API_URL), NOT the raw request URL. Behind a
      // reverse proxy (e.g. Caddy) the inbound hop is plain http://, so deriving
      // the scheme from c.req.url emitted an http:// endpoint even on an https
      // deployment. We deliberately do NOT trust X-Forwarded-Proto/Host here —
      // matching the rest of the codebase's URL-emitting routes — to avoid host-
      // header injection. Self-hosters set PUBLIC_API_URL to their external URL.
      // The path is taken from the actual request so the /sse → /message mapping
      // stays correct regardless of mount point.
      const requestPath = new URL(c.req.url).pathname.replace('/sse', '/message');
      const messageUrl = `${resolveServerUrl(c.req.url)}${requestPath}?sessionId=${sessionId}`;

      await stream.writeSSE({
        event: 'endpoint',
        data: messageUrl
      });

      // Send keepalive pings. Each one that reaches the stream also renews the
      // owner record (#14376); a renewal that lands after the stream closed is
      // deleted again, so it cannot outlive the stream.
      keepalive = setInterval(async () => {
        try {
          await stream.writeSSE({ event: 'ping', data: '' });
        } catch (err) {
          console.warn('[MCP] SSE keepalive failed, closing session:', sessionId, err);
          cleanup();
          return;
        }
        if (!alive) return;
        await recordSseSessionOwner(sessionId, principalKey);
        if (!alive) forgetSseSessionOwner(sessionId);
      }, SSE_KEEPALIVE_INTERVAL_MS);

      try {
        while (alive) {
          const session = sseSessionQueues.get(sessionId);
          if (!session) break;

          if (session.queue.length > 0) {
            const messages = session.queue.splice(0, session.queue.length);
            for (const msg of messages) {
              await stream.writeSSE({
                event: 'message',
                data: JSON.stringify(msg)
              });
            }
          }

          await new Promise(resolve => setTimeout(resolve, 100));
        }
      } finally {
        cleanup();
      }
    });
  }
);

// ============================================
// HTTP POST Transport — JSON-RPC messages
// ============================================

type McpDispatchEarlyReturn = { kind: 'response'; status: number; body: unknown };
type McpDispatchOk = {
  kind: 'ok';
  body: JsonRpcRequest;
  sessionId: string | undefined;
};
type McpDispatchPreflight = McpDispatchEarlyReturn | McpDispatchOk;

/**
 * Shared preflight (rate limit, body parse, JSON-RPC validation, scope check)
 * for the legacy `/message` endpoint and the Streamable HTTP `/sse` POST
 * endpoint. Returns either an early `{ kind: 'response' }` (caller should
 * emit it as-is) or an `{ kind: 'ok' }` with the parsed body and sessionId.
 *
 * sessionId source differs between transports:
 *   - legacy: `?sessionId=` query param (set by SSE `endpoint` event)
 *   - streamable: `Mcp-Session-Id` header (set by server on initialize)
 */
async function preflightMcpRequest(
  c: Context,
  sessionId: string | undefined,
): Promise<McpDispatchPreflight> {
  const apiKey = c.get('apiKey') as
    | (McpApiKeyContext & { scopes: string[]; name?: string; createdBy?: string })
    | undefined;
  const principalKey = apiKey ? mcpPrincipalKey(apiKey) : null;

  if (apiKey && process.env.NODE_ENV === 'production') {
    const redis = getRedis();
    if (!redis) {
      return { kind: 'response', status: 503, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Service temporarily unavailable' } } };
    }
    const limit = mcpMessageRateLimitPerMinute();
    const rate = await rateLimiter(redis, `mcp:msg:${principalKey}`, limit, 60);
    if (!rate.allowed) {
      const retryAfter = Math.max(1, Math.ceil((rate.resetAt.getTime() - Date.now()) / 1000));
      c.header('Retry-After', String(retryAfter));
      return { kind: 'response', status: 429, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limit exceeded' } } };
    }
  }

  const parsedBody = await readJsonRpcBodyWithLimit(c.req.raw, { clone: false });
  if (parsedBody.tooLarge) {
    return { kind: 'response', status: 413, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } } };
  }
  if (parsedBody.parseError) {
    return { kind: 'response', status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } } };
  }
  // B-W03 (#6157, D-B15): full envelope check before any field is
  // dereferenced. JSON `null`, arrays, non-string/empty methods, object/null
  // ids and non-object params used to throw (500) or slip through.
  const envelope = validateJsonRpcEnvelope(parsedBody.body);
  if (!envelope.ok) {
    return { kind: 'response', status: 400, body: { jsonrpc: '2.0', id: envelope.id, error: { code: -32600, message: 'Invalid JSON-RPC request' } } satisfies JsonRpcResponse };
  }
  const body = envelope.body as JsonRpcRequest;

  if (!apiKey || !apiKey.scopes.includes('ai:read')) {
    // B-W02 (#6156, D-B7): a bearer learns which scope to re-authorize for.
    // Additive (the status was already 403) and independent of the step-up flag.
    if (apiKey?.oauthGrantId) {
      c.header('WWW-Authenticate', buildBearerChallenge({ error: 'insufficient_scope', scope: ['mcp:read'] }));
    }
    return { kind: 'response', status: 403, body: { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'API key missing required scope: ai:read' } } satisfies JsonRpcResponse };
  }

  return { kind: 'ok', body, sessionId };
}

async function buildCheckedAuthFromApiKey(
  c: Context,
  apiKey: McpApiKeyWithAuthFields,
): Promise<AuthContext | Response> {
  const auth = await buildAuthFromApiKey({
    id: apiKey.id,
    orgId: apiKey.orgId,
    partnerId: apiKey.partnerId ?? null,
    name: apiKey.name,
    createdBy: apiKey.createdBy,
    scopes: apiKey.scopes,
    principalType: apiKey.principalType,
    principalId: apiKey.principalId ?? null,
    oauthGrantId: apiKey.oauthGrantId ?? null,
    oauthClientId: apiKey.oauthClientId ?? null,
    partnerServicePrincipalId: apiKey.partnerServicePrincipalId ?? null,
  });

  // SR2-15 fail-closed: buildAuthFromApiKey returns null when the key's creator
  // has no resolvable authority for the owning org. Deny the request rather than
  // fabricate an all-sites org auth context.
  if (!auth) {
    return c.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'API key creator has no access to this organization' },
      },
      403,
    );
  }

  if (auth.scope === 'partner' && auth.partnerId) {
    let decision;
    try {
      decision = await enforceIpAllowlist(c, {
        partnerId: auth.partnerId,
        isPlatformAdmin: auth.user?.isPlatformAdmin === true,
        actorId: auth.user?.id ?? null,
        actorEmail: auth.user?.email ?? null,
      });
    } catch (err) {
      console.error('[MCP] IP allowlist check failed for partner-scoped API key:', err);
      captureException(err, c);
      return c.json({ code: 'ip_check_failed', error: 'Access temporarily unavailable' }, 503);
    }

    if (isBlocked(decision)) {
      return c.json(IP_NOT_ALLOWED_BODY, 403);
    }
  }

  return auth;
}

/**
 * B-W02 (#6156, D-B11): a domain denial records WHAT was refused — the
 * canonical tool (after alias resolution) or the resource URI — and its
 * domain, so "who keeps hitting a domain they were not granted" is a query.
 */
function domainDenialAuditDetails(body: JsonRpcRequest, response: JsonRpcResponse, auditExtras: McpAuditExtras): Record<string, unknown> {
  const data = response.error?.data as { reason?: unknown; domain?: unknown } | undefined;
  if (data?.reason !== 'domain_not_granted') return {};
  const params = body.params ?? {};
  // #12427: a call_tool denial names the inner tool (already canonical and bounded).
  const target = body.method === 'resources/read'
    ? { resourceUri: typeof params.uri === 'string' ? boundDeniedName(params.uri) : null }
    : auditExtras.metaTool === 'call_tool' && auditExtras.toolName !== undefined
      ? { canonicalTool: auditExtras.toolName }
      : { canonicalTool: typeof params.name === 'string' ? boundDeniedName(resolveDeprecatedToolAlias(params.name)) : null };
  return { ...target, domain: data.domain, deniedReason: 'domain_not_granted' };
}

/**
 * B-W03 (#6157, D-B19): per-request dispatch context. `correlation` replaces
 * the bare transport session id: it carries a server-minted request UUID
 * (the audit `resourceId`) plus the verified legacy session, if any.
 */
type McpDispatchContext = {
  era: 'legacy' | 'modern';
  correlation: McpRequestCorrelation;
  /** B-W04 (#6158, D-B32): the modern request's declared client capabilities; null/absent in the legacy era. */
  clientCapabilities?: Record<string, unknown> | null;
  /**
   * B-W05 (#6159, D-B40): the HTTP transport. `http_sse` (the deprecated
   * HTTP+SSE `/message` endpoint, always era `legacy`) never advertises or
   * resolves MCP Apps; `streamable` (era `legacy` or `modern`) may. Modern is
   * always `streamable`.
   */
  transport: 'http_sse' | 'streamable';
  /**
   * B-W05 (#6159, D-B42): the client's negotiated extensions for THIS request —
   * memoised (at most one side-key read per request) and never throwing.
   * Handlers receive the resolved value, never the thunk.
   */
  resolveClientExtensions: () => Promise<McpClientExtensions>;
  /** B-W05 (#6159, D-B44): per-request audit additions, read by dispatchAndAudit after dispatch. */
  auditExtras: McpAuditExtras;
};

/**
 * B-W05 (#6159, D-B44): bounded, server-chosen audit additions. #12427's
 * `toolName` / `requestedToolName` are the one exception: caller-supplied tool
 * names, bounded by boundDeniedName before they are stored.
 * B-W06 (#6160, D-B53): `taskId` only when it is a UUID; `taskResult` on a
 * tools/call that returned a CreateTaskResult.
 */
type McpAuditExtras = {
  mcpApp?: string;
  taskId?: string;
  taskResult?: true;
  /**
   * #12427: a tools/call that arrived through call_tool, the canonical inner
   * tool and (when an alias was used) the inner name as sent; both bounded.
   * `toolIsError` marks any tools/call result with isError: true, direct or
   * wrapped (a tool failure is not a JSON-RPC error, so `result` cannot).
   */
  metaTool?: 'call_tool';
  toolName?: string;
  requestedToolName?: string;
  toolIsError?: true;
};

/** Legacy-era methods that may read the negotiated-extension side key (D-B42). */
const MCP_SIDE_KEY_METHODS: ReadonlySet<string> = new Set(['tools/list', 'resources/read', 'tools/call']);

/**
 * B-W05 (#6159): memoise a resolver and degrade any failure to "nothing
 * declared". Today's resolvers cannot reject, so a rejection here is a code
 * defect — reported, not swallowed silently.
 */
function memoizeClientExtensions(resolve: () => Promise<McpClientExtensions>): () => Promise<McpClientExtensions> {
  let pending: Promise<McpClientExtensions> | undefined;
  return () => (pending ??= resolve().catch((err: unknown) => {
    console.error('[MCP] Client-extension resolution failed; treating as undeclared:', err);
    captureException(err);
    return NO_MCP_CLIENT_EXTENSIONS;
  }));
}

async function dispatchAndAudit(
  c: Context,
  body: JsonRpcRequest,
  ctx: McpDispatchContext,
  auth: AuthContext,
  apiKey: McpApiKeyWithAuthFields,
): Promise<JsonRpcResponse> {
  const response = await handleJsonRpc(body, auth, apiKey.scopes, apiKey, c, ctx);
  const sessionId = ctx.correlation.sessionId;
  // B-W05 (#6159, D-B44): memoised, so a handler's read is reused here.
  const clientExtensions = await ctx.resolveClientExtensions();

  // OAuth-bearer callers carry partner-scope tokens with apiKey.orgId=null
  // by design (partner admins span every org). Without the fallback, every
  // authed MCP audit event would lose org attribution.
  const auditOrgId =
    apiKey.orgId ??
    (auth.partnerId ? await resolveDefaultOrgId(auth.partnerId, auth.accessibleOrgIds) : null);
  writeAuditEvent(c, {
    orgId: auditOrgId,
    actorType: 'api_key',
    actorId: apiKey.id,
    action: buildMcpAuditAction(body.method),
    resourceType: 'mcp_request',
    resourceId: ctx.correlation.requestId,
    details: {
      method: body.method,
      hasSession: Boolean(sessionId),
      // Kept for legacy triage queries; the modern era never has one.
      ...(sessionId ? { sessionId } : {}),
      // The stateless era always sends `params._meta`; count only real params
      // there so the field means the same thing in both eras (D-B16 parity).
      hasParams: ctx.era === 'modern'
        ? Object.keys(body.params ?? {}).some((key) => key !== '_meta')
        : Boolean(body.params),
      ...(apiKey.partnerServicePrincipalId
        ? { principalType: 'partner_service_principal', partnerServicePrincipalId: apiKey.partnerServicePrincipalId }
        : {}),
      ...domainDenialAuditDetails(body, response, ctx.auditExtras),
      // B-W05 (#6159, D-B44): both keys absent unless set, so pre-W05 rows and
      // queries are unchanged. `mcpApp` is a registry key, never caller text.
      ...(clientExtensions.ui ? { uiExtension: true } : {}),
      ...(ctx.auditExtras.mcpApp ? { mcpApp: ctx.auditExtras.mcpApp } : {}),
      ...(ctx.auditExtras.taskId ? { taskId: ctx.auditExtras.taskId } : {}),
      ...(ctx.auditExtras.taskResult ? { taskResult: true } : {}),
      // #12427: absent unless set, so a direct call's row is unchanged.
      ...(ctx.auditExtras.metaTool ? { metaTool: ctx.auditExtras.metaTool } : {}),
      ...(ctx.auditExtras.toolName !== undefined ? { toolName: ctx.auditExtras.toolName } : {}),
      ...(ctx.auditExtras.requestedToolName !== undefined ? { requestedToolName: ctx.auditExtras.requestedToolName } : {}),
      ...(ctx.auditExtras.toolIsError ? { toolIsError: true } : {}),
      ...correlationAuditDetails(ctx.correlation),
    },
    result: response.error ? 'failure' : 'success',
    errorMessage: response.error?.message,
  });

  return response;
}

/** SEP-2243 routing headers, raw (decoding happens in the classifier). */
function readMcpRequestHeaders(c: Context) {
  return {
    protocolVersion: c.req.header('MCP-Protocol-Version'),
    method: c.req.header('Mcp-Method'),
    name: c.req.header('Mcp-Name'),
  };
}

/** Body carries the stateless `_meta` version, or the header names a modern version. */
function presentsAsStateless(c: Context, body: JsonRpcRequest): boolean {
  const meta = body.params?._meta;
  const metaHasVersion = typeof meta === 'object' && meta !== null && !Array.isArray(meta)
    && (meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] !== undefined;
  return metaHasVersion || isModernMcpProtocolVersion(c.req.header('MCP-Protocol-Version'));
}

/** A pre-dispatch era rejection (D-B13/D-B15): its own status, never dispatched. */
function mcpRejectionResponse(c: Context, body: JsonRpcRequest, rejection: McpRejection): Response {
  recordMcpEraRejection(rejection.reason);
  return c.json({ jsonrpc: '2.0', id: body.id ?? null, error: rejection.error }, rejection.status);
}

mcpServerRoutes.post(
  '/message',
  async (c) => {
    setHttpSseDeprecationHeaders(c);
    checkMcpOrigin(c, 'legacy');
    const sessionIdFromQuery = c.req.query('sessionId');
    const pre = await preflightMcpRequest(c, sessionIdFromQuery);
    if (pre.kind === 'response') return c.json(pre.body, pre.status as 400 | 403 | 413 | 429 | 503);

    // B-W03 (#6157): the legacy HTTP+SSE endpoint never serves a stateless
    // envelope (D-B13 row 3); before this, one would dispatch unvalidated.
    const decision = classifyMcpRequest({
      body: pre.body,
      headers: readMcpRequestHeaders(c),
      statelessEnabled: mcpStatelessEnabled(),
      endpoint: 'legacy_message',
    });
    if (decision.era === 'reject') return mcpRejectionResponse(c, pre.body, decision.rejection);
    if (decision.era !== 'legacy') {
      // Unreachable by the decision table; fail closed rather than dispatch.
      return c.json({ jsonrpc: '2.0', id: pre.body.id ?? null, error: { code: -32600, message: 'Invalid request for this endpoint' } }, 400);
    }

    const apiKey = c.get('apiKey') as McpApiKeyWithAuthFields;
    const principalKey = mcpPrincipalKey(apiKey);

    // MED-1 follow-through: the streamable POST /sse handler hardens
    // Mcp-Session-Id binding, but /message also accepts a sessionId via the
    // query string and used to pass it straight into dispatchAndAudit. That
    // let an OAuth client POST /message?sessionId=<anything> and have the
    // attacker-supplied string land in audit_logs.resource_id and the tool
    // ledger transport_session_id — even though the response delivery path
    // below still required principal ownership. Validate the sessionId
    // BEFORE dispatch so the audit row never reflects a forged value.
    let trustedSessionId: string | undefined;
    if (pre.sessionId) {
      if (pre.sessionId.startsWith(MCP_SERVER_SESSION_PREFIX)) {
        // Server-minted (Streamable HTTP) id — verify ownership in Redis.
        const redis = getRedis();
        if (!redis) {
          // Cannot verify; refuse to attach the id rather than fail the call
          // outright (legacy SSE clients aren't expected here, but a missing
          // Redis shouldn't bubble up as a hard 503 either).
          trustedSessionId = undefined;
        } else {
          try {
            const stored = await redis.get(`${MCP_SESSION_REDIS_PREFIX}${pre.sessionId}`);
            if (stored === principalKey) {
              trustedSessionId = pre.sessionId;
            }
          } catch (err) {
            console.warn('[MCP] /message session lookup failed:', err);
          }
        }
      } else {
        // Legacy SSE sessionId (UUID from GET /sse). Only honor it if the
        // in-memory map confirms the caller owns the stream.
        const session = sseSessionQueues.get(pre.sessionId);
        if (session && session.principalKey === principalKey) {
          trustedSessionId = pre.sessionId;
        } else if (!session && (c as Context).get(SSE_OWNER_ELSEWHERE_KEY) === principalKey) {
          // The stream is held by another API process; nothing is dispatched.
          return c.json({
            jsonrpc: '2.0',
            id: pre.body.id ?? null,
            error: {
              code: -32000,
              message: 'This MCP session is connected to another API process. The deprecated HTTP+SSE transport needs the process that holds the stream. Use Streamable HTTP (POST /sse).',
            },
          }, 409);
        }
      }
    }

    const auth = await buildCheckedAuthFromApiKey(c, apiKey);
    if (auth instanceof Response) return auth;

    const headerVersion = parseMcpProtocolVersionHeader(c.req.header('MCP-Protocol-Version'));
    const correlation = buildMcpRequestCorrelation({
      era: 'legacy',
      // HTTP+SSE is the 2024-11-05 transport; honour an explicit header only.
      protocolVersion: headerVersion.ok && !headerVersion.assumed ? headerVersion.version : '2024-11-05',
      transport: 'http_sse',
      sessionId: trustedSessionId ?? null,
      principalKey,
      apiKeyId: apiKey.id,
    });
    // B-W05 (#6159, D-B42): the deprecated HTTP+SSE transport never negotiates MCP Apps.
    const response = await dispatchAndAudit(c, pre.body, {
      era: 'legacy',
      correlation,
      transport: 'http_sse',
      resolveClientExtensions: async () => NO_MCP_CLIENT_EXTENSIONS,
      auditExtras: {},
    }, auth, apiKey);

    // Legacy SSE transport: if the request carries a verified-owned sessionId
    // pointing at an active SSE stream, push the response into that stream
    // and return 202. Streamable HTTP clients don't reach this branch (they
    // POST to /sse).
    if (trustedSessionId) {
      const session = sseSessionQueues.get(trustedSessionId);
      if (session && session.principalKey === principalKey) {
        // The 2024-11-05 HTTP+SSE transport predates MCP authorization: the
        // error is delivered on the stream and the POST stays 202, never a
        // step-up 403 (plan Open Decision 2, default A).
        session.queue.push(response);
        return c.json({ status: 'accepted' }, 202);
      }
    }

    return c.json(response, applyInsufficientScopeChallenge(c, apiKey, response));
  }
);

// ============================================
// Streamable HTTP transport (MCP 2025-03-26)
// ============================================
// Single-URL transport: POST /sse delivers the JSON-RPC request and the
// response comes back inline as application/json. GET /sse is left as the
// legacy SSE handler above for backward compatibility with older clients;
// new clients (Claude.ai, ChatGPT) only use POST. DELETE /sse terminates a
// session (no-op here — sessions are stateless).
//
// Session ID, when present, comes from the `Mcp-Session-Id` request header.
// On `initialize` we mint a server-side ID (prefixed `mcp-`), persist
// `(sessionId → principalKey)` in Redis, and return it in the same header.
// Subsequent calls MUST present that server-minted ID and the stored
// principalKey must match the caller's principalKey — otherwise the request
// is rejected before dispatch. This prevents an attacker from stamping
// arbitrary `Mcp-Session-Id` values to muddy audit triage or merge their
// activity into another principal's session (audit finding MCP MED-1).
//
// Rejection status codes (issue #3744):
//   400 — header absent or not server-minted: the client sent something this
//         transport can never accept, and re-initializing won't change that.
//   404 — the header is well-formed but does not resolve to a session this
//         principal owns: unknown, expired/terminated, OR owned by someone
//         else. MCP Streamable HTTP (2025-06-18) Session Management rules 3-4
//         make 404 the signal that tells a client to re-initialize; 403 reads
//         as "authenticated but forbidden" and has no defined recovery, so a
//         client that got it stayed broken until the process was restarted.
//         The TTL below is never refreshed, so this is an ORDINARY event, not
//         just an attack signal. The owned-by-someone-else case answers
//         identically on purpose: a distinct status would confirm "this
//         session id is live" for an id that leaked via logs, telemetry or a
//         proxy, and that caller's only legitimate recovery is to
//         re-initialize under its own principal anyway. The mismatch is still
//         distinguished server-side via a warn log.
//   503 — the session store is unreachable. Deliberately NOT 404: a Redis
//         outage must not make every client re-initialize in a loop.
//
// The minted-session map is keyed in Redis under MCP_SESSION_PREFIX with a
// short TTL (matches OAuth access-token lifetime plus a small buffer). It is
// intentionally NOT sliding — see #3744, which proposed no change to lifetime.
const MCP_SESSION_REDIS_PREFIX = 'mcp-session:';
const MCP_SERVER_SESSION_PREFIX = 'mcp-';
const MCP_SESSION_TTL_SECONDS = envInt('MCP_SESSION_TTL_SECONDS', 11 * 60);

function mintMcpSessionId(): string {
  return `${MCP_SERVER_SESSION_PREFIX}${randomBytes(16).toString('hex')}`;
}

// #3744 follow-through: 404 is the spec's self-heal signal, and that has a cost
// worth paying for deliberately. Under the old 403 a mass session-store loss
// (a Redis flush, an eviction under memory pressure, a failover to an empty
// replica — none of which throw, so none of which reach the 503 paths) was
// LOUD: every client stayed broken until it was restarted, and somebody filed a
// ticket. Under 404 the same event is silent — every client re-initializes and
// carries on — so the incident would now pass unnoticed.
//
// Per-request telemetry is not an option: every session ages out this way by
// design roughly every MCP_SESSION_TTL_SECONDS, so a log line per 404 is pure
// noise with no operator action attached. Instead, count them per process and
// raise ONE Sentry event per window when the rate is far above what ordinary
// expiry can produce. Deliberately coarse — this is a "something ate the
// session store" tripwire, not a metric.
const MCP_UNKNOWN_SESSION_WINDOW_MS = 60_000;
const MCP_UNKNOWN_SESSION_ALERT_THRESHOLD = envInt('MCP_UNKNOWN_SESSION_ALERT_THRESHOLD', 50);

let unknownSessionWindowStart = 0;
let unknownSessionWindowCount = 0;
let unknownSessionWindowAlerted = false;

function recordUnknownMcpSession(): void {
  const now = Date.now();
  if (now - unknownSessionWindowStart >= MCP_UNKNOWN_SESSION_WINDOW_MS) {
    unknownSessionWindowStart = now;
    unknownSessionWindowCount = 0;
    unknownSessionWindowAlerted = false;
  }
  unknownSessionWindowCount += 1;
  if (unknownSessionWindowAlerted || unknownSessionWindowCount < MCP_UNKNOWN_SESSION_ALERT_THRESHOLD) {
    return;
  }
  // Once per window, not once per request.
  unknownSessionWindowAlerted = true;
  captureMessage('MCP unknown/expired Mcp-Session-Id rate is abnormally high', {
    eventCode: 'mcp_session_unknown_rate_high',
    level: 'warning',
    // Bounded and constant — the count itself would be an unbounded tag, and
    // `scrubEvent` drops the message body, so the code is what triage groups on.
    tags: { window_seconds: '60' },
  });
}

mcpServerRoutes.post(
  '/sse',
  async (c) => {
    const sessionIdFromHeader = c.req.header('Mcp-Session-Id') || undefined;
    // NOTE: we do NOT pass the client-supplied header into preflight as a
    // trusted sessionId — the resolved sessionId is determined below after
    // body parsing and after we know whether this is an `initialize` call.
    const pre = await preflightMcpRequest(c, undefined);
    if (pre.kind === 'response') return c.json(pre.body, pre.status as 400 | 403 | 413 | 429 | 503);

    // D-B23: an invalid Origin is 403 for anything that presents as the
    // stateless era — checked BEFORE classification so a malformed stateless
    // request from a bad Origin still gets 403, not a 400. Legacy-looking
    // requests are log-only (Open Decision 4, default A).
    const originDenied = checkMcpOrigin(c, presentsAsStateless(c, pre.body) ? 'modern' : 'legacy');
    if (originDenied) return originDenied;

    // B-W03 (#6157, D-B13): one era decision per request. The flag is read
    // once here and that snapshot drives both classification and every
    // advertised version list.
    const decision = classifyMcpRequest({
      body: pre.body,
      headers: readMcpRequestHeaders(c),
      statelessEnabled: mcpStatelessEnabled(),
      endpoint: 'streamable',
      // B-W06 (#6160, D-B51): tasks/* mirror Mcp-Name only while effective.
      tasksEffective: mcpTasksEffective(),
    });
    if (decision.era === 'reject') return mcpRejectionResponse(c, pre.body, decision.rejection);
    if (decision.era === 'modern') return handleModernStreamableRequest(c, pre.body, decision.meta);

    const apiKey = c.get('apiKey') as McpApiKeyWithAuthFields;
    const principalKey = mcpPrincipalKey(apiKey);
    const isInitialize = pre.body.method === 'initialize';
    // 2025-06-18 §Protocol Version Header: clients MUST send MCP-Protocol-Version
    // on every request after initialize; an unsupported value is a 400. Absent
    // = assume 2025-03-26 (backwards compatibility). Initialize itself carries
    // the version in params, so the header is not checked there.
    let legacyProtocolVersion: McpProtocolVersion;
    if (isInitialize) {
      legacyProtocolVersion = negotiateMcpProtocolVersion(pre.body.params?.protocolVersion);
    } else {
      const parsed = parseMcpProtocolVersionHeader(c.req.header('MCP-Protocol-Version'));
      if (!parsed.ok) {
        return c.json(
          { jsonrpc: '2.0', id: pre.body.id ?? null, error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${parsed.value}` } },
          400,
        );
      }
      legacyProtocolVersion = parsed.version;
    }
    const redis = getRedis();

    // B-W05 (#6159, D-B42): the legacy era declares extensions once, on
    // initialize. Parsed only while the flag is on; otherwise nothing is kept.
    // B-W06 (#6160): legacy keeps `ui` only (Tasks are modern-only, D-B47).
    const initializeExtensions = isInitialize && mcpAppsEnabled()
      ? toLegacyClientExtensions(parseMcpClientExtensions(pre.body.params?.capabilities))
      : NO_MCP_CLIENT_EXTENSIONS;

    let trustedSessionId: string | undefined;
    if (isInitialize) {
      // Ignore any client-supplied Mcp-Session-Id on initialize. The server
      // mints the canonical id and (best-effort) persists ownership.
      trustedSessionId = mintMcpSessionId();
      if (redis) {
        try {
          await redis.setex(
            `${MCP_SESSION_REDIS_PREFIX}${trustedSessionId}`,
            MCP_SESSION_TTL_SECONDS,
            principalKey,
          );
          // B-W05: side key with the SAME absolute, never-refreshed lifetime.
          // No-op unless ui was declared; never throws.
          await writeLegacySessionExtensions(redis, trustedSessionId, initializeExtensions, MCP_SESSION_TTL_SECONDS);
        } catch (err) {
          // We still mint and return the id. Either way the next call fails
          // closed, but WHICH way depends on the failure, so don't promise one:
          //   - a one-off write failure on an otherwise healthy connection →
          //     the next `redis.get` succeeds and finds nothing → 404, and the
          //     client re-initializes;
          //   - a real outage → the next call hits the `!redis` or thrown-`get`
          //     path instead → 503 (see the status table above; a 503 there is
          //     deliberate, so an outage does not stampede every client into
          //     re-initializing).
          console.warn('[MCP] Failed to persist Mcp-Session-Id mapping:', err);
        }
      }
    } else {
      // Non-initialize: require a server-prefixed Mcp-Session-Id header.
      if (!sessionIdFromHeader || !sessionIdFromHeader.startsWith(MCP_SERVER_SESSION_PREFIX)) {
        return c.json(
          {
            jsonrpc: '2.0',
            id: pre.body.id ?? null,
            error: { code: -32600, message: 'Mcp-Session-Id header required (must be server-minted on initialize)' },
          },
          400,
        );
      }
      // If Redis is configured, look up ownership and require principal match.
      // If Redis is unavailable we cannot verify ownership; fail closed.
      if (!redis) {
        return c.json(
          {
            jsonrpc: '2.0',
            id: pre.body.id ?? null,
            error: { code: -32000, message: 'MCP session store unavailable' },
          },
          503,
        );
      }
      let storedPrincipal: string | null = null;
      try {
        storedPrincipal = await redis.get(`${MCP_SESSION_REDIS_PREFIX}${sessionIdFromHeader}`);
      } catch (err) {
        console.warn('[MCP] Failed to read Mcp-Session-Id mapping:', err);
        return c.json(
          {
            jsonrpc: '2.0',
            id: pre.body.id ?? null,
            error: { code: -32000, message: 'MCP session store unavailable' },
          },
          503,
        );
      }
      // #3744: unknown/expired and owned-by-another-principal both answer 404
      // with THIS EXACT body. Built once rather than twice on purpose — the
      // "no session-existence oracle" property holds only while the two
      // responses are indistinguishable, and two copies of a literal are two
      // things a later edit can drift apart.
      const sessionNotFound = () =>
        c.json(
          {
            jsonrpc: '2.0',
            id: pre.body.id ?? null,
            error: { code: -32001, message: 'Mcp-Session-Id not found' },
          },
          404,
        );
      if (!storedPrincipal) {
        // Unknown, or aged out of Redis via MCP_SESSION_TTL_SECONDS (never
        // refreshed, so this is routine). 404 tells the client to re-initialize.
        // Silent per-request on purpose; only an abnormal RATE is reported.
        recordUnknownMcpSession();
        return sessionNotFound();
      }
      if (storedPrincipal !== principalKey) {
        // Same response to the caller, but keep the operator signal: this is
        // the MED-1 case and the only one worth alerting on per-event.
        //
        // Sentry carries the alertable, groupable signal (the console line is
        // grep-only, and nothing in this app forwards console output to
        // Sentry). Detail stays on the console because `scrubEvent` strips
        // message/extra from outbound events — only bounded tags survive, and
        // principal ids are too high-cardinality to be tags.
        captureMessage('MCP Mcp-Session-Id presented by a non-owning principal', {
          eventCode: 'mcp_session_principal_mismatch',
          level: 'warning',
          tags: { transport: 'streamable_http' },
        });
        // Log a short hash rather than the raw id so the log is not itself a
        // session-id leak.
        console.warn('[MCP] Mcp-Session-Id presented by a principal that does not own it:', {
          sessionIdHash: createHash('sha256').update(sessionIdFromHeader).digest('hex').slice(0, 12),
          presentedPrincipal: principalKey,
          storedPrincipal,
        });
        return sessionNotFound();
      }
      trustedSessionId = sessionIdFromHeader;
    }

    // Echo the server-trusted session id back to the client so they can
    // include it on subsequent requests (and so clients can observe the
    // server-minted value on initialize).
    c.header('Mcp-Session-Id', trustedSessionId);

    // JSON-RPC notifications (no `id`) — process for side effects, return 202
    // with empty body per Streamable HTTP spec; do not emit a response body.
    const auth = await buildCheckedAuthFromApiKey(c, apiKey);
    if (auth instanceof Response) return auth;

    const correlation = buildMcpRequestCorrelation({
      era: 'legacy',
      protocolVersion: legacyProtocolVersion,
      transport: 'streamable_http',
      sessionId: trustedSessionId ?? null,
      principalKey,
      apiKeyId: apiKey.id,
      rawClientInfo: isInitialize ? pre.body.params?.clientInfo : undefined,
    });
    const dispatchCtx: McpDispatchContext = {
      era: 'legacy',
      correlation,
      transport: 'streamable',
      // B-W05 (#6159, D-B42): built only after the ownership check above
      // passed. Resolved once per request (memoised; dispatchAndAudit always
      // resolves it for the audit row). The Redis side key is read only with
      // the flag on and only for tools/list, resources/read and tools/call.
      resolveClientExtensions: memoizeClientExtensions(async () => {
        if (!mcpAppsEnabled()) return NO_MCP_CLIENT_EXTENSIONS;
        if (isInitialize) return initializeExtensions;
        if (!MCP_SIDE_KEY_METHODS.has(pre.body.method)) return NO_MCP_CLIENT_EXTENSIONS;
        return readLegacySessionExtensions(redis, trustedSessionId);
      }),
      auditExtras: {},
    };

    if (pre.body.id === undefined) {
      void dispatchAndAudit(c, pre.body, dispatchCtx, auth, apiKey).catch((err) => {
        console.error('[MCP] notification handler error:', err);
      });
      return c.body(null, 202);
    }

    const response = await dispatchAndAudit(c, pre.body, dispatchCtx, auth, apiKey);
    return c.json(response, applyInsufficientScopeChallenge(c, apiKey, response));
  }
);

/**
 * B-W03 (#6157): the stateless `2026-07-28` era on `POST /sse`.
 *
 * Same gates as legacy — `buildCheckedAuthFromApiKey` (creator authority,
 * partner IP allowlist) and the audited dispatcher — so every denial is
 * byte-identical across eras (D-B16). It never reads, mints or echoes
 * `Mcp-Session-Id` and never touches the session store; correlation is the
 * principal plus a server-minted request id (D-B19).
 */
async function handleModernStreamableRequest(
  c: Context,
  body: JsonRpcRequest,
  meta: ModernRequestMeta,
): Promise<Response> {
  const apiKey = c.get('apiKey') as McpApiKeyWithAuthFields;
  const correlation = buildMcpRequestCorrelation({
    era: 'modern',
    protocolVersion: meta.protocolVersion,
    transport: 'streamable_http',
    sessionId: null,
    principalKey: mcpPrincipalKey(apiKey),
    apiKeyId: apiKey.id,
    rawClientInfo: meta.clientInfo,
  });

  const auth = await buildCheckedAuthFromApiKey(c, apiKey);
  if (auth instanceof Response) return auth;

  // A notification has no response; nothing in the modern method set has a
  // side effect worth dispatching one for (D-B17).
  if (body.id === undefined) return c.body(null, 202);

  const response = await dispatchAndAudit(c, body, {
    era: 'modern',
    correlation,
    clientCapabilities: meta.clientCapabilities,
    transport: 'streamable',
    // B-W05 (#6159, D-B42): declared per request; nothing is stored.
    // B-W06 (#6160): each extension counts only while its own flag is on, so
    // a flag-off server sees exactly what it saw before.
    resolveClientExtensions: memoizeClientExtensions(async () => {
      const apps = mcpAppsEnabled();
      const tasks = mcpTasksEffective();
      if (!apps && !tasks) return NO_MCP_CLIENT_EXTENSIONS;
      const declared = parseMcpClientExtensions(meta.clientCapabilities);
      if (!(apps && declared.ui) && !(tasks && declared.tasks)) return NO_MCP_CLIENT_EXTENSIONS;
      return { ui: apps && declared.ui, tasks: tasks && declared.tasks };
    }),
    auditExtras: {},
  }, auth, apiKey);
  const status = resolveMcpHttpStatus('modern', response, applyInsufficientScopeChallenge(c, apiKey, response));
  const decorated: JsonRpcResponse = response.result !== undefined
    ? { ...response, result: decorateModernResult(body.method, response.result as Record<string, unknown>) }
    : response;
  return c.json(decorated, status);
}

mcpServerRoutes.delete('/sse', (c) => {
  // Streamable HTTP DELETE — terminate session. Stateless server, so 204.
  return c.body(null, 204);
});

// ============================================
// JSON-RPC Method Dispatcher
// ============================================

/**
 * `advertiseApps` (B-W05 #6159, D-B40): true only for the streamable
 * transport. HTTP+SSE `/message` shares this builder and never gets Apps, so
 * the default is false and existing one-argument callers are unchanged.
 */
export function buildInitializeResult(
  requestedProtocolVersion?: unknown,
  opts: { advertiseApps?: boolean; toolListMode?: ResolvedMcpToolListMode; progressive?: McpProgressiveGuidance } = {},
) {
  const extensions = opts.advertiseApps ? mcpAppsServerExtensions() : undefined;
  return {
    protocolVersion: negotiateMcpProtocolVersion(requestedProtocolVersion),
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
      ...(extensions ? { extensions } : {}),
    },
    serverInfo: {
      name: 'breeze-rmm',
      title: 'Breeze RMM',
      version: API_VERSION,
    },
    // B-W04 (#6158, D-B34): the approval rules follow MCP_TIER3_INTENTS_ENABLED.
    instructions: buildMcpServerInstructions(mcpTier3IntentsEnabled(), opts.progressive),
    // #12427 (plan Decision 2): reported only in progressive, so a `full`
    // result stays byte-identical to what it was before modes existed.
    ...(opts.toolListMode?.mode === 'progressive' ? { toolListMode: { ...opts.toolListMode } } : {}),
  };
}

/**
 * #12427: the request's own tool-list override. `_meta` is read only in the
 * stateless era (the legacy envelope has no per-request `_meta` contract);
 * the header is read on both.
 */
function readToolListModeOverride(req: JsonRpcRequest, c: Context | undefined, era: McpDispatchContext['era']) {
  const meta = req.params?._meta;
  const metaValue = era === 'modern' && meta !== null && typeof meta === 'object' && !Array.isArray(meta)
    && Object.hasOwn(meta, MCP_TOOL_LIST_META_KEY)
    ? (meta as Record<string, unknown>)[MCP_TOOL_LIST_META_KEY]
    : undefined;
  return readRequestedToolListMode({ header: c?.req.header(MCP_TOOL_LIST_HEADER), meta: metaValue });
}

async function handleJsonRpc(
  req: JsonRpcRequest,
  auth: AuthContext,
  scopes: string[],
  apiKey: McpApiKeyContext | undefined,
  c: Context | undefined,
  ctx: McpDispatchContext,
): Promise<JsonRpcResponse> {
  try {
    // #12427: one tool list mode per request, resolved from the ORIGINAL
    // envelope before anything is dispatched, so initialize, server/discover,
    // tools/list and tools/call all read the same value. A contradictory or
    // misspelt override is refused (and audited by the caller), never guessed.
    const requestedMode = readToolListModeOverride(req, c, ctx.era);
    if (!requestedMode.ok) return jsonRpcError(req.id, -32602, 'Invalid params', { reason: requestedMode.reason });
    const toolListMode = resolveMcpToolListMode({
      requestOverride: requestedMode.mode,
      // The authenticated principal's own row, read by its auth middleware
      // (#12429). A partner service principal key stores no mode.
      credential: apiKey
        ? apiKey.partnerServicePrincipalId
          ? { mcpToolListMode: null, partnerServicePrincipal: true }
          : { mcpToolListMode: parseStoredMcpToolListMode(apiKey.mcpToolListMode), partnerServicePrincipal: false }
        : null,
      deploymentDefault: mcpToolListDefault(),
    });
    // The progressive instructions' inputs, from the caller's own catalog
    // (registry + intrinsics; tenant and flow tools are never named there).
    const progressiveGuidance = async (): Promise<McpProgressiveGuidance | undefined> => (toolListMode.mode === 'progressive'
      ? progressiveGuidanceFor((await buildToolsListEntries({
        scopes, auth, apiKey, clientExtensions: NO_MCP_CLIENT_EXTENSIONS, dynamicTools: false,
      })).entries)
      : undefined);

    // B-W03 (#6157, D-B17): lifecycle methods are per era. In the stateless
    // era `initialize` / `notifications/initialized` do not exist and
    // `server/discover` replaces them; each falls through to -32601 in the
    // other era (still audited by the caller).
    if (ctx.era === 'legacy' && req.method === 'initialize') {
      return jsonRpcResult(req.id, buildInitializeResult(
        (req.params as { protocolVersion?: unknown } | undefined)?.protocolVersion,
        { advertiseApps: ctx.transport === 'streamable', toolListMode, progressive: await progressiveGuidance() },
      ));
    }
    if (ctx.era === 'legacy' && req.method === 'notifications/initialized') {
      // Client acknowledgment — no response needed but return empty result
      return jsonRpcResult(req.id, {});
    }
    if (ctx.era === 'modern' && req.method === 'server/discover') {
      return jsonRpcResult(req.id, buildDiscoverResult({ toolListMode, progressive: await progressiveGuidance() }));
    }

    switch (req.method) {
      case 'tools/list':
        return await handleToolsList(req.id, scopes, auth, req.params, apiKey, await ctx.resolveClientExtensions(), toolListMode);

      case 'tools/call': {
        // #12427: call_tool is unwrapped ONCE, here (and in the pre-auth
        // classifier), so every reader below — the Apps counter, every gate in
        // handleToolsCall, the rate limit, the ledger and the audit — sees the
        // inner name. Mode and protocol classification already ran on the
        // original envelope.
        const unwrapped = unwrapCallToolRequest(req.params);
        if (unwrapped.wrapped) ctx.auditExtras.metaTool = 'call_tool';
        if ('invalid' in unwrapped) return jsonRpcError(req.id, -32602, 'Invalid params', { reason: unwrapped.invalid });
        const params = unwrapped.params ?? {};
        if (unwrapped.wrapped) {
          const canonical = resolveDeprecatedToolAlias(unwrapped.params.name);
          if (isToolEnvGatedOff(canonical)) {
            // A switched-off or hidden tool is recorded exactly as an unknown name: the submitted
            // name only, never its canonical name (feature maturity registry, no existence oracle).
            ctx.auditExtras.toolName = boundDeniedName(unwrapped.params.name);
          } else {
            ctx.auditExtras.toolName = boundDeniedName(canonical);
            if (canonical !== unwrapped.params.name) ctx.auditExtras.requestedToolName = boundDeniedName(unwrapped.params.name);
          }
        }
        noteMcpAppToolCall(params, ctx.auditExtras);
        // B-W06 (#6160, D-B47): Tasks are modern-only and declared per request.
        const tasksDeclared = ctx.era === 'modern' && (await ctx.resolveClientExtensions()).tasks;
        const response = await handleToolsCall(req.id, params, auth, scopes, apiKey, c, ctx.correlation, ctx.clientCapabilities ?? null, tasksDeclared, {
          surface: unwrapped.wrapped ? 'call_tool' : 'direct',
          toolListMode,
          clientExtensions: await ctx.resolveClientExtensions(),
        });
        if (tasksDeclared && isCreateTaskResponse(response)) ctx.auditExtras.taskResult = true;
        if ((response.result as { isError?: unknown } | undefined)?.isError === true) ctx.auditExtras.toolIsError = true;
        return response;
      }

      case 'resources/list':
        return handleResourcesList(req.id, parseStoredMcpDomains(apiKey?.mcpDomains));

      case 'resources/templates/list':
        return handleResourceTemplatesList(req.id, parseStoredMcpDomains(apiKey?.mcpDomains));

      case 'resources/read':
        return await handleResourcesRead(req.id, req.params ?? {}, auth, parseStoredMcpDomains(apiKey?.mcpDomains), {
          clientExtensions: await ctx.resolveClientExtensions(),
          scopes,
          apiKey,
          auditExtras: ctx.auditExtras,
        });

      case 'prompts/list':
        return handlePromptsList(req.id);

      case 'prompts/get':
        return handlePromptsGet(req.id, req.params ?? {});

      // B-W06 (#6160, D-B47/D-B51): Tasks are modern-only and exist only
      // while effective; otherwise these are exactly the default below.
      case 'tasks/get':
      case 'tasks/update':
      case 'tasks/cancel':
        if (ctx.era === 'modern' && mcpTasksEffective()) {
          return await handleTasksRequest(req.method, req.id, req.params ?? {}, auth, scopes, apiKey, ctx);
        }
      // falls through
      default:
        return jsonRpcError(req.id, -32601, `Method not found: ${req.method}`);
    }
  } catch (err) {
    // Raw driver text must not reach an MCP client (#2603).
    const message = sanitizeThrownToolError('mcp_jsonrpc', err, { method: req.method });
    return jsonRpcError(req.id, -32000, message);
  }
}

// ============================================
// MCP interactive-approval-only gate
// ============================================
//
// User decision, 2026-08-02: ALL Tier 3 tools require interactive approval —
// no exceptions for tools that predate this change. The ONLY exception is the
// operator opt-in MCP_UNATTENDED_TIER3_PRINCIPALS: principals named there may
// call core-registry Tier 3 (never Tier 4, tenant or bootstrap tools) without
// approval; see isUnattendedTier3PrincipalOverMcp. Everything below describes
// the default for every other principal. The MCP
// server has NO interactive approval surface (the durable action_intents
// Tier 3 approval workflow is an interactive-web-app-only construct), so
// rather than continue trusting the API key holder at the scope level (the
// old model — see the removed "MCP server auto-executes Tier 3 tools without
// approval" comment that used to sit where the gate below is applied), MCP
// now fails closed on every Tier 3 call: `tools/call` denies with a
// structured MCP_APPROVAL_REQUIRED error instead of invoking executeTool,
// and `tools/list` doesn't advertise a tool that can never actually be
// invoked over this transport. The in-app (non-MCP) execution path is
// completely unaffected — this gate lives only in this route, never in
// aiGuardrails.ts, which still governs the real tier/approval behavior the
// interactive app's action_intents workflow acts on.
//
// The gate reuses the SAME effective-tier resolution `tools/call` already
// computes (`Math.max(baseTier, checkGuardrails(...).tier)`, honoring
// TIER1_ACTIONS/TIER2_ACTIONS/TIER3_ACTIONS per-action escalation/downgrade
// for multiplexed tools) — there is no separate hand-maintained tool list for
// the tier-3 case, so a future tool that lands at Tier 3 is gated
// automatically with zero extra wiring.
//
// MCP_APPROVAL_REQUIRED_EXTRA_TOOLS exists ONLY for tools whose registered
// tier UNDERSTATES their risk over an unattended transport like MCP — today
// that's just collect_evidence (Tier 2 in-app because it goes through the
// same confirm-before-execute UI as any Tier 2 mutation, but it dispatches a
// privileged device-side extraction command, including a screenshot, so an
// unattended MCP caller must not be able to trigger it without human
// approval the way a Tier 3 call cannot). Do not add tools here to route
// around normal tier design — fix the tier in aiGuardrails.ts instead if a
// tool's tier is simply wrong; this constant is a narrow, documented
// exception, not a second gating mechanism.
// Exported read-only for the MCP App registry contract (B-W05 #6159, D-B46).
export const MCP_APPROVAL_REQUIRED_EXTRA_TOOLS: Readonly<Record<string, true>> = {
  collect_evidence: true,
};

const MCP_APPROVAL_REQUIRED_ERROR = {
  error: 'This action requires interactive approval and cannot be executed over MCP. Run it from the Breeze web app AI assistant, where it goes through the approval workflow.',
  code: 'MCP_APPROVAL_REQUIRED',
} as const;

// B-W04 (#6158, D-B34) — Tier-3 over MCP via action intents.

// Lazy for the same reason as liveResolveTenantTools below: the intent
// service touches the db/schema barrel at module-evaluation time, and a dozen
// sibling mcpServer.*.test.ts files replace `../db/schema` with a narrow
// object literal. Loaded only when a Tier-3 call is filed or an action-status
// tool is called.
async function liveMcpIntentCreation(): Promise<typeof McpIntentCreation> {
  return import('../services/mcpIntentCreation');
}

/** True when this credential can own an `mcp_api` intent (human API key or OAuth grant). */
/**
 * The reviewed risk and the MCP ceiling in force when a reviewed proposal may
 * run without approval for a principal on MCP_UNATTENDED_TIER3_PRINCIPALS
 * (`mcpUnattendedProposalDecision`: the reviewer lane's rules plus the
 * partner's MCP ceiling), for the audit row. Null for anything unresolved or
 * refused, which leaves the call on the approval gate.
 */
async function proposalRunsUnattended(
  context: GuardrailContext | undefined,
  proposalId: unknown,
  proposalOrgId: string | null,
  deviceIds: readonly string[],
): Promise<{ riskTier: string; ceiling: string } | null> {
  const riskTier = context?.proposal?.riskTier;
  if (!riskTier || !proposalOrgId || typeof proposalId !== 'string') return null;
  const decision = await mcpUnattendedProposalDecision(proposalId, proposalOrgId, deviceIds);
  if (decision.refusal !== null || decision.ceiling === null) return null;
  return { riskTier, ceiling: decision.ceiling };
}

function canOwnMcpIntents(auth: AuthContext, apiKey: McpApiKeyContext | undefined): boolean {
  return mcpOriginRef(auth.principal) !== null
    && (apiKey as { principalType?: string } | undefined)?.principalType !== 'service'
    && !apiKey?.partnerServicePrincipalId;
}

const MCP_INTENT_FLAT_SUFFIX = ' (Requires approval in the Breeze mobile or web app: the call returns a pending action — use get_action_status.)';

/** A get_action_status / cancel_action / continuation status body. */
function mcpActionStatusResult(id: string | number, status: McpActionStatus, extra: Record<string, unknown> = {}): JsonRpcResponse {
  const structured = { ...status, ...extra };
  return jsonRpcResult(id, {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
  });
}

const MCP_ACTION_NOT_FOUND = { reason: 'not_found' } as const;

// Bootstrap auth tools are destructive tenant mutations (send invites /
// configure defaults). They live outside the main aiTools registry, so they
// do not have a getToolTier entry, but their shared execution ledger has
// always classified them as Tier 3.
const BOOTSTRAP_TOOL_TIER = 3;

/**
 * True when `tools/call` must deny this tool/action over MCP instead of
 * executing it: effective tier 3 (see the constant's block comment for why
 * this is unconditional and reuses the shared tier resolution), or an
 * explicit sub-Tier-3 extra.
 */
function isMcpApprovalRequired(
  toolName: string,
  effectiveTier: number,
  opts: { unattendedPrincipal: boolean; toolInput?: unknown } = { unattendedPrincipal: false },
): boolean {
  // Isolation always uses the dedicated service; an unattended opt-in cannot lift it.
  if (isNetworkIsolationCommand(toolName, opts.toolInput)) return true;
  // Only Tier 3 is ever lifted (see MCP_UNATTENDED_TIER3_PRINCIPALS); Tier 4
  // has no approval path and stays denied for everyone.
  if (opts.unattendedPrincipal && effectiveTier === 3) return false;
  return effectiveTier >= 3 || MCP_APPROVAL_REQUIRED_EXTRA_TOOLS[toolName] === true;
}

/** Tier floor MCP applies on top of the registry tier (3 for approval extras). */
function mcpTierFloor(toolName: string): number {
  return MCP_APPROVAL_REQUIRED_EXTRA_TOOLS[toolName] === true ? 3 : 0;
}

/**
 * True when EVERY possible invocation of this tool resolves to a gated tier —
 * i.e. it can never be successfully called over MCP, so `tools/list` should
 * not advertise it (the "advertised-but-dead" pattern this payoff exists to
 * eliminate). Three cases:
 *   1. A wholly-gated extra (MCP_APPROVAL_REQUIRED_EXTRA_TOOLS) — no action
 *      of this tool escapes the gate regardless of tier.
 *   2. A flat Tier 3 tool (base tier 3) — `tools/call`'s effective tier is
 *      `Math.max(baseTier, guardrailTier)`, which can never fall below the
 *      base tier, so every action is unconditionally Tier 3.
 *   3. A multiplexed tool whose `action` enum is fully covered by
 *      TIER3_ACTIONS for that tool — every value a caller could legally pass
 *      escalates to Tier 3, even though the tool's base tier is lower.
 * A tool with base tier <3 and either no `action` enum or at least one action
 * NOT in TIER3_ACTIONS stays listed — some invocation of it can succeed.
 */
function isToolWhollyGatedOverMcp(
  toolName: string,
  inputSchema: unknown,
  getTier: (name: string) => number | undefined,
  unattendedPrincipal = false,
): boolean {
  const baseTier = getTier(toolName);
  // A designated unattended principal can call Tier 3 (incl. approval extras,
  // floored to Tier 3), so only Tier 4+ stays wholly gated for it. The
  // tier/scope/allowlist filter in handleToolsList still decides visibility.
  if (unattendedPrincipal) return baseTier !== undefined && baseTier >= 4;
  if (MCP_APPROVAL_REQUIRED_EXTRA_TOOLS[toolName] === true) return true;

  if (baseTier === undefined) return false;
  if (baseTier >= 3) return true;

  const actionEnum = extractActionEnum(inputSchema);
  if (!actionEnum || actionEnum.length === 0) return false; // not a multiplexer — fixed at base tier <3, never gated

  const tier3Actions = TIER3_ACTIONS[toolName];
  if (!tier3Actions || tier3Actions.length === 0) return false;
  return actionEnum.every((action) => tier3Actions.includes(action));
}

/** Pull the `action` property's JSON-Schema `enum` off a tool's input_schema, if present. */
function extractActionEnum(inputSchema: unknown): string[] | null {
  if (!inputSchema || typeof inputSchema !== 'object') return null;
  const properties = (inputSchema as { properties?: Record<string, unknown> }).properties;
  const actionProp = properties?.action as { enum?: unknown[] } | undefined;
  if (!actionProp || !Array.isArray(actionProp.enum)) return null;
  return actionProp.enum.filter((v): v is string => typeof v === 'string');
}

/**
 * #10027: the read-only actions of a registry-Tier-3 tool that `tools/call`
 * runs directly with MCP_TIER3_INTENTS_ENABLED on (see `readBelowIntentTier`).
 * Classified by the real checkGuardrails, so the description cannot claim a
 * lift the gate does not grant. Empty for an approval extra (floored to 3).
 */
function mcpDirectReadActionsForTool(toolName: string): string[] {
  if (getToolTier(toolName) !== 3 || mcpTierFloor(toolName) >= 3) return [];
  const key = TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action';
  const candidates = new Set([...(TIER1_ACTIONS[toolName] ?? []), ...(TIER2_ACTIONS[toolName] ?? [])]);
  return [...candidates].filter((action) => {
    const check = checkGuardrails(toolName, { [key]: action });
    return check.allowed && check.tier < 3 && isReadOnlyResolution(toolName, check);
  }).sort();
}

function mcpIntentFlatSuffix(toolName: string): string {
  const reads = mcpDirectReadActionsForTool(toolName);
  if (reads.length === 0) return MCP_INTENT_FLAT_SUFFIX;
  const key = TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action';
  const noun = key === 'action' ? 'actions' : `${key} values`;
  // Built from the flat suffix so the two wordings cannot drift.
  return `${MCP_INTENT_FLAT_SUFFIX.slice(0, -1)} `
    + `Read-only ${noun} ${reads.map((a) => `"${a}"`).join(', ')} run directly without approval.)`;
}

/**
 * Which of a tool's declared actions are gated over MCP — used to append a
 * "these actions require the web app" note to a mixed multiplexer's
 * `tools/list` description. Empty for a wholly-gated tool (it's suppressed
 * entirely, see isToolWhollyGatedOverMcp) and for a tool with no gated
 * actions at all.
 */
function gatedActionsForTool(toolName: string, inputSchema: unknown, unattendedPrincipal = false): string[] {
  if (unattendedPrincipal) return [];
  const actionEnum = extractActionEnum(inputSchema);
  if (!actionEnum) return [];
  const tier3Actions = new Set(TIER3_ACTIONS[toolName] ?? []);
  return actionEnum.filter((action) => tier3Actions.has(action));
}

// ============================================
// Tenant (BYO MCP) tools — Task A10, live seams
// ============================================

// Dynamic import — same reason as mcpExecutionOrg.ts's `liveDeviceArgs`:
// `toolSources/resolver.ts` touches `toolSourceTools` at MODULE-EVALUATION
// time (its `RESOLVE_TOOL_ROW_SELECTION` object literal), and a dozen sibling
// `mcpServer.*.test.ts` files replace `../db/schema` with a narrow object
// literal that predates that table. A static top-level import here would
// pull `toolSourceTools` into every one of their module graphs just from
// importing `mcpServerRoutes` — before any of them ever exercises tools/list
// or tools/call. Deferred to call time instead, so only a real request path
// (or this file's own `mcpServer.test.ts`, which mocks the resolver/execute
// modules directly) ever evaluates it.
//
// #6046: every tenant-tool resolution on this surface passes `targetOrgId` —
// an org id that has ALREADY been access-checked by `resolveMcpExecutionOrgId`
// (org-key / org-principal pin, else a caller-supplied orgId gated on
// `auth.canAccessOrg`, else the caller's first accessible org). Without it the
// resolver's partner-scope branch only matches partner-wide rows, so an
// org-owned source was invisible to a partner-scoped MCP session. Never pass a
// raw `toolInput.orgId` here; the resolver additionally re-derives the target
// org's partner live and requires it to match `auth.partnerId`.
async function liveResolveTenantTools(
  auth: AuthContext,
  targetOrgId: string | null,
): Promise<TenantToolDescriptor[]> {
  const { resolveTenantTools } = await import('../services/toolSources/resolver');
  return resolveTenantTools(auth, targetOrgId);
}

async function liveResolveTenantToolByName(
  auth: AuthContext,
  toolName: string,
  targetOrgId: string | null,
): Promise<TenantToolDescriptor | null> {
  const { resolveTenantToolByName } = await import('../services/toolSources/resolver');
  return resolveTenantToolByName(auth, toolName, targetOrgId);
}

// #6102: same lazy-import reasoning as `liveResolveTenantToolByName` above —
// only called on that function's failure branch, so the extra module load
// costs nothing on the hot (tool resolves) path.
async function liveResolveTenantToolHealthByName(
  auth: AuthContext,
  toolName: string,
  targetOrgId: string | null,
): Promise<{ found: boolean; sourceStatus?: 'active' | 'error' | 'disabled' }> {
  const { resolveTenantToolHealthByName } = await import('../services/toolSources/resolver');
  return resolveTenantToolHealthByName(auth, toolName, targetOrgId);
}

async function liveExecuteTenantTool(
  d: TenantToolDescriptor,
  toolInput: Record<string, unknown>,
  auth: AuthContext,
  opts: { surface: 'mcp'; orgId: string | null; actor?: { kind: 'api_key'; id: string } },
): Promise<string> {
  const { executeTenantTool } = await import('../services/toolSources/execute');
  return executeTenantTool(d, toolInput, auth, opts);
}

/**
 * Detailed (never-throws, `isError`-carrying) form of {@link liveExecuteTenantTool}
 * — same lazy-import reasoning applies. `handleTenantToolCall` uses this
 * instead of the string form so it can set `isError` on the JSON-RPC result
 * and record the true outcome on the audit row, mirroring what the CORE
 * (non-tenant) Tier-3 lifecycle already does via `Tier3ExecutionOutcome`.
 */
async function liveExecuteTenantToolDetailed(
  d: TenantToolDescriptor,
  toolInput: Record<string, unknown>,
  auth: AuthContext,
  opts: { surface: 'mcp'; orgId: string | null; actor?: { kind: 'api_key'; id: string } },
): Promise<{ isError: boolean; text: string }> {
  const { executeTenantToolDetailed } = await import('../services/toolSources/execute');
  return executeTenantToolDetailed(d, toolInput, auth, opts);
}

// ============================================
// tools/list
// ============================================

/**
 * B-W05 (#6159, D-B43): the per-caller inputs of the core-registry tools/list
 * filter, computed once per request. Extracted from handleToolsList without
 * behaviour change so the MCP App gate in resources/read asks exactly the
 * same "is this tool listed for this caller?" question.
 */
type McpListingContext = {
  domainGrant: McpDomainGrant;
  hasExecute: boolean;
  requireExecuteAdmin: boolean;
  hasExecuteAdmin: boolean;
  hasWrite: boolean;
  callerFailsMfaGate: boolean;
  /** #10930: true when the tool's handler refuses this caller on every call (partner-wide gate). */
  partnerWideRefused: (toolName: string) => boolean;
  /** True for a PARTNER_SCOPE_ONLY_TOOLS tool and an org-scoped caller (#11287). */
  partnerScopeRefused: (toolName: string) => boolean;
  ownsIntents: boolean;
  canRunTier3Unattended: (toolName: string) => boolean;
  canFileTier3Intent: (toolName: string) => boolean;
};

function buildMcpListingContext(
  scopes: string[],
  auth: AuthContext,
  apiKey: McpApiKeyContext | undefined,
): McpListingContext {
  const unattendedPrincipal = isUnattendedTier3PrincipalOverMcp(apiKey);
  // B-W02 (#6156): per-grant tool domains — a second axis on the SAME filter,
  // applied after every existing gate. Listed ⇒ callable: handleToolsCall
  // applies the identical predicate to the canonical name.
  const domainGrant = parseStoredMcpDomains(apiKey?.mcpDomains);
  const hasExecute = scopes.includes('ai:execute');
  const requireExecuteAdmin = shouldRequireExecuteAdminInProd();
  const hasExecuteAdmin = scopes.includes('ai:execute_admin');
  const hasWrite = hasExecute || scopes.includes('ai:write');
  // Listed ⇒ callable: a designated principal only escapes the approval gate
  // for a Tier 3 action it can also pass the scope/admin/allowlist gates for.
  // Otherwise the tool is listed exactly as for any other principal.
  const canRunTier3Unattended = (toolName: string) => unattendedPrincipal
    && hasExecute && (!requireExecuteAdmin || hasExecuteAdmin)
    && (process.env.NODE_ENV !== 'production' || isExecuteToolAllowedInProd(toolName));
  // #8340: some tool actions are refused in their handler unless the session
  // carries the live MFA claim (services/aiToolMfaGate.ts). API-key and OAuth
  // callers carry token:{}, so with ENABLE_2FA on they can never clear it —
  // advertise those actions as unavailable, independent of the approval gate
  // (a designated unattended principal still has no MFA claim).
  const callerFailsMfaGate = mfaGateRefusesCaller(auth);
  // B-W04 (#6158, D-B34): with MCP_TIER3_INTENTS_ENABLED on, a Tier-3 tool this
  // caller could file for approval is listed (listed ⇒ callable: the call
  // returns pending_approval). Same scope/admin/allowlist conditions as the
  // call; approval extras (collect_evidence) are never liftable.
  const intentsOn = mcpTier3IntentsEnabled();
  const ownsIntents = canOwnMcpIntents(auth, apiKey);
  const canFileTier3Intent = (toolName: string) => intentsOn && ownsIntents
    && MCP_APPROVAL_REQUIRED_EXTRA_TOOLS[toolName] !== true
    && hasExecute && (!requireExecuteAdmin || hasExecuteAdmin)
    && (process.env.NODE_ENV !== 'production' || isExecuteToolAllowedInProd(toolName));

  return {
    domainGrant,
    hasExecute,
    requireExecuteAdmin,
    hasExecuteAdmin,
    hasWrite,
    callerFailsMfaGate,
    // #10930: an MCP credential's context never carries partnerOrgAccess
    // (buildAuthFromApiKey), so canManagePartnerWidePolicies is false for it and
    // the PARTNER_WIDE_ONLY_TOOLS handlers refuse every call. The gate stays
    // fail-closed; this only stops advertising what it refuses.
    partnerWideRefused: (toolName: string) => partnerWideGateRefusesTool(toolName, auth),
    // #11287: PARTNER_SCOPE_ONLY_TOOLS handlers answer PARTNER_SCOPE_REQUIRED to every org-scoped caller.
    partnerScopeRefused: (toolName: string) => partnerScopeGateRefusesTool(toolName, auth),
    ownsIntents,
    canRunTier3Unattended,
    canFileTier3Intent,
  };
}

/** B-W05 (#6159): the per-tool filter body of handleToolsList, moved verbatim. */
function isToolListedForCaller(
  tool: ReturnType<typeof getToolDefinitions>[number],
  ctx: McpListingContext,
): boolean {
  const {
    domainGrant, hasExecute, requireExecuteAdmin, hasExecuteAdmin, hasWrite,
    callerFailsMfaGate, canRunTier3Unattended, canFileTier3Intent,
  } = ctx;
  // Deployment kill switch (e.g. FLOWS_ENABLED): never listed when off.
  if (isToolEnvGatedOff(tool.name)) return false;
  // A wholly-gated tool (every possible invocation resolves to a gated
  // tier — see isToolWhollyGatedOverMcp) is never advertised: every call to
  // it would be denied by the tools/call gate below, so listing it is
  // exactly the advertised-but-dead pattern this payoff eliminates.
  if (isToolWhollyGatedOverMcp(tool.name, tool.input_schema, getToolTier, canRunTier3Unattended(tool.name) || canFileTier3Intent(tool.name))) return false;
  // Same invariant for the MFA gate: every call would be refused by the handler.
  if (callerFailsMfaGate && isToolWhollyMfaGated(tool.name, extractActionEnum(tool.input_schema))) return false;
  // And for the partner-wide gate (#10930) and the partner-scope check (#11287).
  if (ctx.partnerWideRefused(tool.name)) return false;
  if (ctx.partnerScopeRefused(tool.name)) return false;

  const registryTier = getToolTier(tool.name);
  if (registryTier === undefined) return false;
  const tier = Math.max(registryTier, mcpTierFloor(tool.name));

  if (!isMcpToolGranted(domainGrant, tool.name)) return false;

  // Tier 1 (read-only) = ai:read is enough
  if (tier <= 1) return true;
  // Tier 2 (low-risk mutations) = ai:write
  if (tier === 2) return hasWrite;
  // Tier 3+ (destructive) = ai:execute. (A FLAT Tier 3 tool never reaches
  // here — isToolWhollyGatedOverMcp already suppressed it above — but a
  // multiplexer whose base tier is <3 can still surface here if only SOME
  // of its actions escalate to Tier 3, and those callers need ai:execute
  // to reach the tools/call gate at all, same as before this payoff.)
  return hasExecute && (!requireExecuteAdmin || hasExecuteAdmin)
    // Listed ⇒ callable: tools/call rejects a Tier 3 tool missing from the
    // production allowlist, so don't advertise it. Only a whole-tool Tier 3
    // (flat Tier 3 or an approval extra) is filtered here; a mixed
    // multiplexer keeps its lower-tier actions.
    && (tier < 3 || process.env.NODE_ENV !== 'production' || isExecuteToolAllowedInProd(tool.name));
}

/**
 * B-W05 (#6159, D-B43): the one MCP App gate, shared by tools/list (`_meta.ui`)
 * and resources/read (the view). Flag and declaration are checked first so
 * flag-off and non-declaring callers pay nothing; the RBAC check runs only for
 * a listed tool, and a thrown check fails closed (not available).
 */
async function isMcpAppAvailableForCaller(
  app: McpAppDefinition,
  auth: AuthContext,
  clientExtensions: McpClientExtensions,
  listedForCaller: () => boolean,
): Promise<boolean> {
  const flagOn = mcpAppsEnabled();
  const declared = clientExtensions.ui;
  if (!flagOn || !declared) return false;
  const listed = listedForCaller();
  if (!listed) return false;
  let permissionGranted = false;
  try {
    permissionGranted = !(await checkPermissionRequirement(auth, app.permission));
  } catch (err) {
    console.error('[MCP] Permission check failed for MCP App:', app.key, err);
    captureException(err);
  }
  return isMcpAppAvailable({ flagOn, declared, listedForCaller: listed, permissionGranted });
}

/** B-W05 (#6159, D-B44): a tools/call of an app's tool is counted for the go/no-go. */
function noteMcpAppToolCall(params: Record<string, unknown> | undefined, auditExtras: McpAuditExtras): void {
  if (!mcpAppsEnabled() || typeof params?.name !== 'string') return;
  const app = findMcpAppByTool(resolveDeprecatedToolAlias(params.name));
  if (app) auditExtras.mcpApp = app.key;
}

/**
 * #12427: the caller's `full` catalog — exactly what tools/list has always
 * listed, in the same order: registry tools and intrinsics, then tenant, then
 * flow tools, each block sorted by name. The one catalog every surface reads:
 * the `full` and `progressive` lists, search_tools, get_tool_details and the
 * progressive instructions, so discovery can never name a tool this caller
 * could not list.
 *
 * `approvalNotes` maps a registry tool to the parenthetical sentences the list
 * appended to its description (approval, MFA), for search_tools rows.
 * `dynamicTools: false` skips tenant and flow resolution (both read the
 * database): the instructions and the measurement script name neither.
 */
export async function buildToolsListEntries(input: {
  scopes: string[];
  auth: AuthContext;
  apiKey?: McpApiKeyContext;
  clientExtensions: McpClientExtensions;
  dynamicTools?: boolean;
}): Promise<{
  entries: McpToolListEntry[];
  listing: McpListingContext;
  approvalNotes: ReadonlyMap<string, string>;
  /** Dynamic sources that failed to resolve (the catalog degrades to without them). */
  incomplete: McpCatalogSource[];
}> {
  const { scopes, auth, apiKey, clientExtensions } = input;
  const dynamicTools = input.dynamicTools ?? true;
  const listing = buildMcpListingContext(scopes, auth, apiKey);
  const { domainGrant, hasWrite, callerFailsMfaGate, ownsIntents, canRunTier3Unattended, canFileTier3Intent } = listing;
  const allTools = getToolDefinitions();

  // Filter tools based on API key scopes.
  const scopedTools = allTools.filter((tool) => isToolListedForCaller(tool, listing));

  // B-W05 (#6159, D-B43): `_meta.ui` for each app whose tool is listed here
  // and whose gate holds for this caller. Empty unless flag on + declared.
  const appToolMeta = new Map<string, ReturnType<typeof mcpAppToolMeta>>();
  if (mcpAppsEnabled() && clientExtensions.ui) {
    for (const app of MCP_APPS) {
      const listed = scopedTools.some((tool) => tool.name === app.toolName);
      if (await isMcpAppAvailableForCaller(app, auth, clientExtensions, () => listed)) {
        appToolMeta.set(app.toolName, mcpAppToolMeta(app));
      }
    }
  }

  const approvalNotes = new Map<string, string>();
  const incomplete: McpCatalogSource[] = [];
  const result = scopedTools.map((tool) => {
    // A mixed multiplexer (some but not all actions gated over MCP) stays
    // listed — its ungated actions (typically reads/drafts) still work —
    // but its MCP-visible description gains a note about which don't.
    const gatedActions = gatedActionsForTool(tool.name, tool.input_schema, canRunTier3Unattended(tool.name));
    // An action behind both gates is reported once, under approval.
    const mfaGatedActions = callerFailsMfaGate
      ? mfaGatedActionsForTool(tool.name, extractActionEnum(tool.input_schema)).filter((a) => !gatedActions.includes(a))
      : [];
    const quote = (actions: string[]) => actions.map((a) => `"${a}"`).join(', ');
    let description = tool.description ?? '';
    // B-W04: actions this caller can file for approval get the approval
    // wording; anything still ineligible (MFA-gated) keeps today's sentence.
    // A FLAT Tier-3 tool (base tier >= 3) is approval-gated on every action,
    // so it gets the one flat suffix below rather than a partial action list.
    const flatIntentTool = canFileTier3Intent(tool.name) && !canRunTier3Unattended(tool.name)
      && (getToolTier(tool.name) ?? 0) >= 3;
    const intentActions = canFileTier3Intent(tool.name)
      ? gatedActions.filter((a) => !(callerFailsMfaGate && isMfaGatedToolAction(tool.name, a)))
      : [];
    const webAppOnlyActions = gatedActions.filter((a) => !intentActions.includes(a));
    if (webAppOnlyActions.length > 0) {
      description += ` (Actions ${quote(webAppOnlyActions)} require interactive approval and are not available over MCP — use the Breeze web app AI assistant for those.)`;
    }
    if (intentActions.length > 0 && !flatIntentTool) {
      description += ` (Actions ${quote(intentActions)} require approval in the Breeze mobile or web app: the call returns a pending action — use get_action_status.)`;
    }
    if (flatIntentTool) {
      description += mcpIntentFlatSuffix(tool.name);
    }
    if (mfaGatedActions.length > 0) {
      description += ` (Actions ${quote(mfaGatedActions)} require a multi-factor-authenticated session and are not available over MCP — use the Breeze web app AI assistant, signed in with MFA, for those.)`;
    }
    const note = description.slice((tool.description ?? '').length).trim();
    if (note) approvalNotes.set(tool.name, note);
    const presentation = buildMcpToolPresentation(tool, getToolTier(tool.name), getToolDomain(tool.name));
    // B-W05: merged, so `app.breeze/domain` survives and `_meta` keeps its position.
    const appMeta = appToolMeta.get(tool.name);
    return {
      ...presentation,
      ...(appMeta ? { _meta: { ...presentation._meta, ...appMeta } } : {}),
      name: tool.name,
      description,
      inputSchema: tool.input_schema,
    };
  });

  // B-W02 (#6156, #2550): `whoami` is server-intrinsic, tier 1 and domain
  // `core` — listed for every principal (including a core-only grant) and
  // sorted with the registry tools below.
  result.push({ ...MCP_WHOAMI_TOOL_LIST_ENTRY });
  // B-W04 (#6158, D-B31): the two action-status intrinsics, for every
  // credential that can own an mcp_api intent — also with the flag off, so
  // queued intents can still be read and cancelled.
  if (ownsIntents) {
    result.push({ ...MCP_GET_ACTION_STATUS_TOOL_LIST_ENTRY } as (typeof result)[number]);
    if (hasWrite) result.push({ ...MCP_CANCEL_ACTION_TOOL_LIST_ENTRY } as (typeof result)[number]);
  }

  // Bootstrap auth tools (send_deployment_invites, configure_defaults) live
  // outside the main registry and carry a FIXED Tier 3 classification, so
  // `isMcpApprovalRequired(name, 3)` is unconditionally true for every one of
  // them: they are NEVER advertised over MCP while this transport has no
  // interactive approval surface. Deliberately not a filtered loop — a loop
  // that can never push reads as if some bootstrap tool might be listed.
  // `handleToolsCall` denies them with MCP_APPROVAL_REQUIRED to match, with
  // or without the MCP_UNATTENDED_TIER3_PRINCIPALS opt-in (onboarding-only tools).

  // Tenant (BYO MCP) tools — Task A10. Same scope formula as the core
  // registry above (tier 1 = ai:read; tier 2 = ai:write; tier 3 = ai:execute
  // + the execute_admin lever), applied to each descriptor's own tier. A
  // resolution failure (DB hiccup, etc.) degrades to no tenant tools rather
  // than failing tools/list for the entire core registry.
  let tenantResult: Array<Omit<(typeof result)[number], 'inputSchema'> & { inputSchema: Record<string, unknown> }> = [];
  if (dynamicTools) try {
    // #6046: the same access-checked default org tools/call falls back to when
    // the caller supplies no `orgId` (no tool input exists at list time), so
    // every org-owned tool listed here resolves on a bare tools/call.
    const tenant = await liveResolveTenantTools(auth, resolveMcpExecutionOrgId(apiKey, auth, {}));
    tenantResult = tenant
      // #6401: tier-3 tenant descriptors are NEVER listed — same
      // advertised-but-dead invariant as isToolWhollyGatedOverMcp enforces for
      // the core registry above (listed ⇒ callable). handleTenantToolCall's
      // isMcpApprovalRequired gate denies every effective tier 3 unconditionally
      // (this transport has no interactive approval surface), so a listed
      // tier-3 tool could never actually be called. Revisit when tier-3-over-MCP
      // support lands (#6158) — do not widen this filter before then.
      // (MCP_UNATTENDED_TIER3_PRINCIPALS does not apply to tenant tools — see
      // handleTenantToolCall.)
      .filter((d) => d.tier <= 1 || (d.tier === 2 && hasWrite))
      // B-W02 (#6156): tenant (BYO MCP) tools are the `integrations` domain.
      .filter(() => isDomainGranted(domainGrant, MCP_TENANT_TOOL_DOMAIN))
      .map((d) => ({
        ...buildMcpToolPresentation(d.definition, d.tier, 'integrations', { external: true }),
        name: d.definition.name,
        description: d.definition.description,
        inputSchema: d.definition.input_schema,
      }));
  } catch (err) {
    console.error('[MCP] Failed to resolve tenant tools for the tool catalog:', err);
    captureException(err);
    incomplete.push('tenant');
  }

  // W5 PR C (#5220): flow tools (`flow__<slug>`), listed only when callable
  // right now (tier 1; tier 2 with ai:write; tier 3 never) under the domain
  // the flow tools live in. Same degrade-to-none rule as tenant tools.
  // listMcpFlowTools answers [] with FLOWS_ENABLED off before any read.
  let flowResult: typeof tenantResult = [];
  if (dynamicTools) try {
    const flowDomain = mcpToolDomain('list_flows');
    if (isDomainGranted(domainGrant, flowDomain)) {
      const flowTools = await listMcpFlowTools(auth, resolveMcpExecutionOrgId(apiKey, auth, {}), { hasWrite });
      flowResult = flowTools.map((t) => ({
        ...buildMcpToolPresentation({ name: t.name, input_schema: t.inputSchema }, t.tier, flowDomain),
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
    }
  } catch (err) {
    console.error('[MCP] Failed to resolve flow tools for the tool catalog:', err);
    captureException(err);
    incomplete.push('flow');
    flowResult = [];
  }

  const entries: McpToolListEntry[] = [...result.sort(byToolName), ...tenantResult.sort(byToolName), ...flowResult.sort(byToolName)];
  return { entries, listing, approvalNotes, incomplete };
}

const byToolName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'en');

/** #12427: the intrinsics tools/list already lists (each under its own condition). */
const MCP_LISTED_INTRINSICS: ReadonlySet<string> = new Set([
  MCP_WHOAMI_TOOL_NAME, MCP_GET_ACTION_STATUS_TOOL_NAME, MCP_CANCEL_ACTION_TOOL_NAME,
]);

/**
 * #12427: the `progressive` list — the caller's `full` entries for the
 * registry's alwaysLoad tools and the intrinsics (each exactly as `full`
 * emits it), plus the three meta-tools, in name order. Registry entries gain
 * the Agent SDK hint keys (OD-7); `full` never carries them.
 */
export function presentProgressiveList(entries: readonly McpToolListEntry[]): McpToolListEntry[] {
  const core = entries.flatMap((entry): McpToolListEntry[] => {
    if (MCP_LISTED_INTRINSICS.has(entry.name)) return [entry];
    if (isTenantToolName(entry.name) || !isAlwaysLoadedToolName(entry.name)) return [];
    const hint = getToolSearchHint(entry.name);
    return [{
      ...entry,
      _meta: { ...entry._meta, ...(hint ? { 'anthropic/searchHint': hint } : {}), 'anthropic/alwaysLoad': true },
    }];
  });
  const meta = MCP_META_TOOL_LIST_ENTRIES.map((entry) => ({ ...entry, _meta: { ...entry._meta } }));
  return [...core, ...meta].sort(byToolName);
}

/**
 * #12427: what the progressive instructions may name — the domains of the
 * caller's listable registry tools (intrinsics, tenant and flow tools have no
 * index line) and every name in the caller's `full` catalog plus the
 * meta-tools.
 */
export function progressiveGuidanceFor(entries: readonly McpToolListEntry[]): McpProgressiveGuidance {
  const present = new Set<AiToolDomain>();
  for (const entry of entries) {
    if (MCP_LISTED_INTRINSICS.has(entry.name) || isTenantToolName(entry.name)) continue;
    const domain = entry._meta['app.breeze/domain'];
    if (isAiToolDomain(domain)) present.add(domain);
  }
  return {
    domains: AI_TOOL_DOMAINS.filter((domain) => present.has(domain)),
    listableNames: new Set([...entries.map((entry) => entry.name), ...MCP_META_TOOL_NAMES]),
  };
}

async function handleToolsList(
  id: string | number,
  scopes: string[],
  auth: AuthContext,
  params: Record<string, unknown> | undefined,
  apiKey: McpApiKeyContext | undefined,
  clientExtensions: McpClientExtensions,
  toolListMode: ResolvedMcpToolListMode,
): Promise<JsonRpcResponse> {
  const { entries } = await buildToolsListEntries({ scopes, auth, apiKey, clientExtensions });
  const all = toolListMode.mode === 'progressive' ? presentProgressiveList(entries) : entries;
  const pageSize = mcpToolsListPageSize();
  if (pageSize <= 0) return jsonRpcResult(id, { tools: all });

  // #6407: the catalog above is per-principal and can shift between pages
  // (tenant-tool resolution failure, a scope/tenant-tool change mid-session).
  // Bind the cursor to a fingerprint of THIS response's catalog + principal so
  // a page-2 request can prove its offset still indexes the same list.
  const principalRef = apiKey?.id ?? 'unauthenticated';
  const catalogFingerprint = computeToolsListCatalogFingerprint(principalRef, all.map((tool) => tool.name));

  let offset = 0;
  if (params?.cursor !== undefined) {
    const decoded = decodeToolsListCursor(params.cursor);
    if (decoded === null) return jsonRpcError(id, -32602, 'Invalid cursor');
    if (decoded.catalogFingerprint !== catalogFingerprint) {
      return jsonRpcError(
        id,
        -32602,
        'Tools list changed since this cursor was issued; call tools/list again without a cursor to restart enumeration',
      );
    }
    offset = decoded.offset;
  }

  const page = all.slice(offset, offset + pageSize);
  const next = offset + pageSize < all.length
    ? encodeToolsListCursor(offset + pageSize, catalogFingerprint)
    : undefined;
  return jsonRpcResult(id, next ? { tools: page, nextCursor: next } : { tools: page });
}

// ============================================
// tools/call
// ============================================

/**
 * #6408: core AI tools overwhelmingly signal failure by RETURNING
 * `JSON.stringify({ error: '…' })` rather than throwing, so the thrown-error
 * path below never sees them. Returns the error message when `safeText` is a
 * PURE returned error — a top-level string `error` and no other key except a
 * string `code` and the `_chat` compaction marker — and undefined otherwise.
 *
 * The predicate is deliberately narrow: plenty of tools return an `error`
 * field ALONGSIDE real data (partial results, `error: null`), and those are
 * successful calls. Only a payload whose entire content is the error is a
 * tool-execution error.
 */
function pureReturnedToolError(safeText: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(safeText);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const object = parsed as Record<string, unknown>;
  if (typeof object.error !== 'string') return undefined;
  // A string `code` is part of the refusal (e.g. MFA_REQUIRED, #8340), not
  // data returned alongside an error.
  if (object.code !== undefined && typeof object.code !== 'string') return undefined;
  if (!Object.keys(object).every((key) => key === 'error' || key === 'code' || key === '_chat')) return undefined;
  return object.error;
}

const MCP_PARTNER_WIDE_UNAVAILABLE_ERROR = {
  error: PARTNER_WIDE_UNAVAILABLE_OVER_MCP_MESSAGE,
  code: 'ACCESS_DENIED',
} as const;

const MCP_PARTNER_SCOPE_REQUIRED_ERROR = {
  error: PARTNER_SCOPE_REQUIRED_OVER_MCP_MESSAGE,
  code: 'PARTNER_SCOPE_REQUIRED',
} as const;

// The partner-wide refusals handlers return, in their several per-tool
// wordings ("orgAccess must be \"all\"", "Full partner organization access is
// required", "Full partner scope is required ...").
const PARTNER_WIDE_REFUSAL_PATTERN = /full partner (?:org(?:anization)? access|scope)|orgAccess must be "all"/i;

/**
 * #10930: a mixed tool (only some actions or rows are partner-wide) stays
 * listed, and its handler refuses the partner-wide part. For a caller without
 * full partner org access, which is every MCP credential, swap that refusal's
 * text for the one MCP wording; the code and the handler's decision are kept.
 * Only a pure returned error is touched, never data that mentions the phrase.
 */
function rewritePartnerWideRefusalForMcp(result: string, auth: AuthContext): string {
  if (canManagePartnerWidePolicies(auth)) return result;
  const error = pureReturnedToolError(result);
  if (error === undefined || !PARTNER_WIDE_REFUSAL_PATTERN.test(error)) return result;
  return JSON.stringify({ ...(JSON.parse(result) as Record<string, unknown>), error: PARTNER_WIDE_UNAVAILABLE_OVER_MCP_MESSAGE });
}

function structuredFromSafeText(safeText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(safeText);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const object = parsed as Record<string, unknown>;
    // Digests and pure returned errors are text, not successful tool data.
    if (object.summarized === true) return undefined;
    if (pureReturnedToolError(safeText) !== undefined) return undefined;
    return object;
  } catch {
    return undefined;
  }
}

// B-W02 (#6156, D-B7): ONLY the two tier-scope denials carry this reason —
// the one thing a client can fix by re-authorizing with a wider mcp scope.
// ai:execute_admin, approval, MFA, RBAC, allowlist and domain denials never do.
/**
 * #12427: per-call options. `surface` is how the call arrived: `direct` is a
 * plain tools/call, `call_tool` is the inner call of the call_tool meta-tool.
 */
type McpCallOptions = {
  surface: 'direct' | 'call_tool';
  toolListMode: ResolvedMcpToolListMode;
  clientExtensions: McpClientExtensions;
};

const INSUFFICIENT_SCOPE_EXECUTE = { reason: 'insufficient_scope', requiredScope: 'ai:execute' } as const;
const INSUFFICIENT_SCOPE_WRITE = { reason: 'insufficient_scope', requiredScope: 'ai:write' } as const;

async function handleToolsCall(
  id: string | number,
  params: Record<string, unknown>,
  auth: AuthContext,
  scopes: string[],
  apiKey: McpApiKeyContext | undefined,
  c: Context | undefined,
  correlation: McpRequestCorrelation,
  clientCapabilities: Record<string, unknown> | null,
  /** B-W06 (#6160): this modern request declared the Tasks extension (and Tasks are effective). */
  tasksDeclared: boolean,
  /** #12427: how this call arrived and the request's resolved tool list mode. No defaults: every caller says. */
  options: McpCallOptions,
): Promise<JsonRpcResponse> {
  const requestedToolName = params.name as string;
  const toolInput = (params.arguments ?? {}) as Record<string, unknown>;

  if (!requestedToolName) {
    return jsonRpcError(id, -32602, 'Missing required parameter: name');
  }

  // #12427: call_tool never targets a meta-tool (no recursion, no wrapped
  // discovery), checked on the CANONICAL name and before the continuation
  // branch, so neither an alias nor a requestState can slip one through.
  // Direct search_tools / get_tool_details calls stay callable.
  if (options.surface === 'call_tool' && typeof requestedToolName === 'string'
    && MCP_META_TOOL_NAMES.has(resolveDeprecatedToolAlias(requestedToolName))) {
    return jsonRpcError(id, -32602, 'Invalid params', { reason: 'meta_tool_target' });
  }

  // B-W04 (#6158, D-B32): a 2026-07-28 MRTR retry of an approval elicitation.
  // It never files or executes anything; the only gates it needs are the
  // ai:read preflight (already passed) and the always-granted core domain —
  // `decline` additionally needs ai:write, checked inside.
  if (correlation.era === 'modern' && params.requestState !== undefined) {
    return handleToolsCallContinuation(id, params, auth, scopes, apiKey, c, resolveDeprecatedToolAlias(requestedToolName), tasksDeclared, options.surface);
  }

  // B-W02 (#6156): parsed once per call; a missing value fails closed.
  const domainGrant = parseStoredMcpDomains(apiKey?.mcpDomains);

  // W5 PR C (#5220): flow tools FIRST — `isTenantToolName('flow__x')` is true
  // (the name parses as tenant slug `flow`), so a flow tool must never fall
  // into the tenant branch below.
  if (isFlowToolName(requestedToolName)) {
    return handleFlowToolCall(id, requestedToolName, toolInput, auth, scopes, domainGrant, apiKey, c, correlation);
  }

  // Tenant (BYO MCP) tools — Task A10. Named `<slug>__<name>` (never true of
  // any core registry name — asserted by aiToolsRegistryParity.test.ts), so
  // the dispatch is unambiguous by name shape alone. Handled by its own path
  // entirely: it never touches getToolTier/checkGuardrails/checkToolPermission,
  // which know nothing about tenant tools.
  if (isTenantToolName(requestedToolName)) {
    return handleTenantToolCall(id, requestedToolName, toolInput, auth, scopes, domainGrant, apiKey, c, correlation);
  }

  // Resolve deprecated tool names ONCE, here, before any name-keyed gate below
  // (tier lookup, guardrails, MCP approval gate, production execute allowlist,
  // RBAC permission check, schema validation, dispatch) — so an aliased call is
  // authorized as the canonical tool and cannot pick up a different gate than
  // the real name. Aliases are dispatch-only and are never returned by
  // `tools/list`; see services/aiToolAliases.ts for why (#5362).
  const toolName = resolveDeprecatedToolAlias(requestedToolName);
  if (toolName !== requestedToolName) {
    console.warn(
      `[MCP] Deprecated tool name "${requestedToolName}" called; dispatching as "${toolName}". Re-run tools/list — the old name is removed next release.`,
    );
  }

  // Deployment kill switch (e.g. FLOWS_ENABLED) or a hidden feature's tool (feature maturity
  // registry): answered exactly like an unknown tool, before the domain gate, so it is not an
  // existence oracle. Echo the submitted name: naming the canonical tool of an alias would
  // confirm that the gated tool exists.
  if (isToolEnvGatedOff(toolName)) return jsonRpcError(id, -32602, `Unknown tool: ${requestedToolName}`);

  // B-W02 (#6156, #2550): `whoami` is core (always domain-granted) and tier 1
  // (any principal that got past the ai:read preflight may call it). Pure:
  // it reports what the gates below would decide, it does not bypass them.
  if (toolName === MCP_WHOAMI_TOOL_NAME) {
    return handleWhoamiCall(id, auth, scopes, domainGrant, options.toolListMode, apiKey);
  }
  // B-W04 (#6158, D-B31): core, server-intrinsic; ownership-checked inside.
  if (toolName === MCP_GET_ACTION_STATUS_TOOL_NAME) {
    return handleActionStatusCall(id, auth, apiKey, toolInput);
  }
  if (toolName === MCP_CANCEL_ACTION_TOOL_NAME) {
    return handleCancelActionCall(id, auth, scopes, apiKey, toolInput);
  }
  // #12427: core, server-intrinsic, read-only, callable in either mode. The
  // catalog is this caller's own `full` list (whatever the mode), so neither
  // can rank, describe or name a tool the caller could not list.
  if (toolName === MCP_SEARCH_TOOLS_TOOL_NAME || toolName === MCP_GET_TOOL_DETAILS_TOOL_NAME) {
    const { entries, approvalNotes, incomplete } = await buildToolsListEntries({ scopes, auth, apiKey, clientExtensions: options.clientExtensions });
    const outcome = toolName === MCP_SEARCH_TOOLS_TOOL_NAME
      ? handleSearchTools(entries, toolInput, approvalNotes, incomplete)
      : handleGetToolDetails(entries, toolInput, incomplete);
    return 'error' in outcome
      ? jsonRpcError(id, outcome.error.code, outcome.error.message, outcome.error.data)
      : jsonRpcResult(id, outcome.result);
  }

  // Bootstrap auth tools (send_deployment_invites, configure_defaults) live
  // outside the main aiTools registry but dispatch through this authed path.
  const bootstrapAuthTool = bootstrapModule?.authTools.find(
    (t) => t.definition.name === toolName,
  );

  // B-W02 (#6156) domain gate, on the CANONICAL name (so a deprecated alias
  // cannot reach a domain its grant lacks) and BEFORE the bootstrap branch,
  // guardrails and every other gate — a restricted principal learns nothing
  // about a tool outside its grant. It only ever adds a denial; the approval,
  // scope, allowlist, RBAC and rate-limit gates below still run for anything
  // it lets through. A name no registry knows keeps today's "Unknown tool"
  // answer, so the gate is never an oracle for which tool names exist.
  if (domainGrant.restricted && (bootstrapAuthTool || getToolTier(toolName) !== undefined)) {
    const domain = mcpToolDomain(toolName);
    if (!isDomainGranted(domainGrant, domain)) {
      const denial = buildDomainNotGrantedError(toolName, domain);
      return jsonRpcError(id, denial.code, denial.message, denial.data);
    }
  }

  if (bootstrapAuthTool) {
    // Onboarding-only tools: the unattended opt-in does not apply (they are
    // never listed, so listed ⇒ callable holds).
    if (isMcpApprovalRequired(toolName, BOOTSTRAP_TOOL_TIER)) {
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(MCP_APPROVAL_REQUIRED_ERROR) }],
        isError: true,
      });
    }
    return dispatchBootstrapAuthTool(
      id,
      bootstrapAuthTool,
      toolInput,
      auth,
      scopes,
      apiKey,
      c,
      correlation,
    );
  }

  // Isolation cannot become an MCP intent either. Check before registry lookup so
  // release_containment stays denied by name even before its AI tool is registered.
  if (isNetworkIsolationCommand(toolName, toolInput)) {
    return jsonRpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify(MCP_APPROVAL_REQUIRED_ERROR) }],
      isError: true,
    });
  }

  // Check scope-based access
  const baseTier = getToolTier(toolName);
  if (baseTier === undefined) {
    return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
  }

  // Refused here with the one MCP wording, before any intent is filed (an
  // mcp_api intent is released under buildAuthFromApiKey again, so it would be
  // refused there too):
  // - #10930: a tool whose handler refuses every call without full partner org
  //   access (not listed for this caller either, isToolListedForCaller);
  // - #11287: a listed mixed tool's call whose partner-wide target is in its
  //   input (a partner baseline create).
  if (partnerWideGateRefusesTool(toolName, auth) || partnerWideGateRefusesCall(toolName, toolInput, auth)) {
    const refusal = { ...MCP_PARTNER_WIDE_UNAVAILABLE_ERROR, error: partnerWideOverMcpRefusalMessage(toolName) };
    return jsonRpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify(refusal) }],
      isError: true,
    });
  }
  // #11287: the same for a tool whose handler refuses every org-scoped caller
  // (not listed for one either): refused here, before an intent card is filed
  // that its release could only fail.
  if (partnerScopeGateRefusesTool(toolName, auth)) {
    return jsonRpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify(MCP_PARTNER_SCOPE_REQUIRED_ERROR) }],
      isError: true,
    });
  }

  // Run guardrails BEFORE the scope gates so the EFFECTIVE tier (which a
  // per-action escalation can raise above the tool's static base tier — e.g.
  // registry_operations base tier 1 but action:'delete_key' → tier 3) drives
  // the scope gates, the production allowlist, the execute_admin lever, AND
  // the ledger-creation condition below. checkGuardrails is pure (input-only,
  // no auth-context or DB side effects), so reordering is safe. Without this,
  // a destructive sub-action on a low-base-tier tool would sail past the gates
  // on an ai:read-only key.
  // A proposal-backed run_script is tiered from the proposal's reviewed risk,
  // so the guardrail needs that context; without it every such call is denied
  // as proposal_context_missing. Looked up within the caller's org reach
  // (propose_script files the proposal under the target device's org), the
  // same lookup the chat gate uses. The handler still re-checks the proposal
  // and every device under this auth.
  const isProposalRun = toolName === 'run_script' && typeof toolInput.proposalId === 'string' && toolInput.proposalId.length > 0;
  const proposalLookup = isProposalRun
    ? await loadProposalGuardrailContextForCaller(toolInput, auth)
    : null;
  const guardrailContext = proposalLookup?.context;
  const guardrailCheck = checkGuardrails(toolName, toolInput, guardrailContext);
  if (!guardrailCheck.allowed) {
    return jsonRpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ error: guardrailCheck.reason }) }],
      isError: true
    });
  }

  // Effective tier = max of the tool's static base tier and any per-action
  // escalation from guardrails. checkGuardrails can also DOWNGRADE a sub-action
  // (a read-only action on a high-base-tier tool returns tier 1 via
  // TIER1_ACTIONS); Math.max DELIBERATELY ignores those downgrades so a
  // sub-action can never weaken the scope requirement below the tool's static
  // base tier. Do not "fix" this to honor the guardrail tier directly — that
  // would silently weaken the gate.
  //
  // Fail CLOSED on a malformed guardrail tier: if checkGuardrails ever returns
  // a non-finite tier (unreachable given current types, but a security gate
  // must not fall through to the permissive base tier on a partial result),
  // DENY rather than silently dropping to baseTier.
  if (!Number.isFinite(guardrailCheck.tier)) {
    console.error('[MCP] Guardrail check returned a non-finite tier for tool:', toolName, guardrailCheck.tier);
    return jsonRpcError(id, -32000, 'Unable to evaluate tool guardrails');
  }
  // MCP_APPROVAL_REQUIRED_EXTRA_TOOLS are Tier 3 over MCP (their registered
  // tier understates unattended risk). Flooring them here means that under the
  // MCP_UNATTENDED_TIER3_PRINCIPALS opt-in they still need ai:execute,
  // ai:execute_admin (production), the production allowlist and the Tier 3
  // ledger lifecycle, exactly like any other Tier 3 call.
  const tier = Math.max(baseTier, guardrailCheck.tier, mcpTierFloor(toolName));

  // MCP interactive-approval-only gate (see the block comment above
  // MCP_APPROVAL_REQUIRED_EXTRA_TOOLS). Deliberately checked BEFORE the scope
  // gates below — this is an unconditional deny regardless of what scope the
  // caller holds, not "insufficient scope" (those gates report that
  // distinctly). executeTool is never reached for a gated tool/action.
  // Only an effective Tier 3 call can be lifted (isMcpApprovalRequired re-checks
  // this too); checking it here keeps the intent readable at the call site.
  //
  // A reviewed AI proposal is lifted only up to the risk ceiling the operator
  // set for the proposal's partner (`mcp_unattended_proposal_max_risk`,
  // default 'none'). Above it, the listed principal gets the normal approval
  // gate like any other caller.
  // A group target resolves only through an approved intent
  // (aiToolsScripts `loadFrozenGroupTargetArguments`), so an unattended
  // proposal run must name its devices; a groupId call keeps the gate.
  const unattendedProposal = tier === 3 && isProposalRun && isUnattendedTier3PrincipalOverMcp(apiKey)
    && Array.isArray(toolInput.deviceIds) && toolInput.deviceIds.length > 0
    && (toolInput.groupId === undefined || toolInput.groupId === null)
    ? await proposalRunsUnattended(
      guardrailContext,
      toolInput.proposalId,
      proposalLookup?.proposalOrgId ?? null,
      (toolInput.deviceIds as unknown[]).filter((v): v is string => typeof v === 'string'),
    )
    : null;
  const unattendedPrincipal = tier === 3
    && isUnattendedTier3PrincipalOverMcp(apiKey)
    && (!isProposalRun || unattendedProposal !== null);
  // #10027: with MCP_TIER3_INTENTS_ENABLED on, a READ-ONLY call whose own
  // classification (checkGuardrails, floored for approval extras) is below
  // Tier 3 is not filed for approval: createActionIntent refuses a read below
  // Tier 3 (tool_not_tier3), and a read has nothing to approve. These are the
  // TIER1_ACTIONS / TIER2_READONLY_ACTIONS reads on a static-Tier-3 tool
  // (execute_command list_processes, manage_services list, ...), the same
  // `isReadOnlyResolution` formula headless agents use. A below-Tier-3 action
  // that is NOT read-only (edr_endpoint_action scan) keeps the intent path;
  // createMcpActionIntent files it at the tool's Tier 3
  // (needsRegistryTier3Approval). Only the approval decision follows the
  // action: `tier` stays the Math.max above, so the ai:execute /
  // ai:execute_admin / production-allowlist gates and the Tier-3 ledger below
  // still apply. With the flag off the gate is unchanged (B-W04 D-B37).
  // Only an effective Tier 3 is ever lifted: Tier 4 has no approval path, so a
  // per-action table entry must never let a Tier-4 tool past this gate.
  const readBelowIntentTier = tier === 3
    && Math.max(guardrailCheck.tier, mcpTierFloor(toolName)) < 3
    && isReadOnlyResolution(toolName, guardrailCheck);
  const approvalRequired = isMcpApprovalRequired(toolName, tier, { unattendedPrincipal, toolInput })
    && !(readBelowIntentTier && mcpTier3IntentsEnabled());
  // B-W04 (#6158, D-B30): with MCP_TIER3_INTENTS_ENABLED OFF this gate is
  // exactly today's (same position, same body). ON, a call this credential
  // can file continues through every gate below into the intent branch; any
  // other gated call keeps the refusal, its JSON gaining `reason`. The scope
  // and allowlist conditions are left to the gates below, which report them
  // as they always have.
  let intentRefusal: McpIntentIneligibleReason | null = null;
  if (approvalRequired && mcpTier3IntentsEnabled()) {
    const action = typeof toolInput.action === 'string' ? toolInput.action : undefined;
    const eligibility = isMcpIntentEligible({
      flagOn: true,
      ref: canOwnMcpIntents(auth, apiKey) ? mcpOriginRef(auth.principal) : null,
      isServiceKey: !canOwnMcpIntents(auth, apiKey),
      toolName,
      registryTier: baseTier,
      effectiveTier: tier,
      isTenantTool: false,
      isBootstrapTool: false,
      isApprovalExtra: MCP_APPROVAL_REQUIRED_EXTRA_TOOLS[toolName] === true,
      mfaRefused: isMfaGatedToolAction(toolName, action) && mfaGateRefusesCaller(auth),
      scopes,
      requireExecuteAdmin: shouldRequireExecuteAdminInProd(),
      allowedInProd: isExecuteToolAllowedInProd(toolName),
      isProduction: process.env.NODE_ENV === 'production',
    });
    if (!eligibility.ok && eligibility.reason !== 'scope' && eligibility.reason !== 'not_allowlisted') {
      intentRefusal = eligibility.reason;
    }
  }
  if (approvalRequired && (!mcpTier3IntentsEnabled() || intentRefusal)) {
    return jsonRpcResult(id, {
      content: [{
        type: 'text',
        text: JSON.stringify(intentRefusal ? { ...MCP_APPROVAL_REQUIRED_ERROR, reason: intentRefusal } : MCP_APPROVAL_REQUIRED_ERROR),
      }],
      isError: true,
    });
  }
  // Past the gate with approvalRequired ⇒ the flag is on and this call is
  // filed for approval below, after scope, allowlist, RBAC, rate limit and
  // execution-org resolution — never executed here.
  const fileAsIntent = approvalRequired;
  // Past the gate with an effective Tier 3 call means approval was skipped for
  // a named principal, or (#10027, flag on) the action itself is a read below Tier 3.
  // Only the former is an approval bypass. Carried to the audit row so an unattended run is
  // distinguishable from every other Tier 3 row in an investigation.
  const approvalBypassPrincipal = unattendedPrincipal ? mcpPrincipalRef(apiKey) : null;

  const hasExecute = scopes.includes('ai:execute');
  const requireExecuteAdmin = shouldRequireExecuteAdminInProd();
  const hasExecuteAdmin = scopes.includes('ai:execute_admin');
  const hasWrite = hasExecute || scopes.includes('ai:write');

  if (tier >= 3 && !hasExecute) {
    return jsonRpcError(id, -32603, `Tool "${toolName}" requires ai:execute scope`, INSUFFICIENT_SCOPE_EXECUTE);
  }
  if (tier >= 3 && requireExecuteAdmin && !hasExecuteAdmin) {
    return jsonRpcError(id, -32603, `Tool "${toolName}" requires ai:execute_admin scope in production`);
  }
  if (tier === 2 && !hasWrite) {
    return jsonRpcError(id, -32603, `Tool "${toolName}" requires ai:write scope`, INSUFFICIENT_SCOPE_WRITE);
  }

  // In production, enforce tool allowlist for tier 3+ (destructive) tools
  if (tier >= 3 && process.env.NODE_ENV === 'production' && !isExecuteToolAllowedInProd(toolName)) {
    return jsonRpcError(id, -32603, `Tool "${toolName}" is not in MCP_EXECUTE_TOOL_ALLOWLIST for production`);
  }

  // RBAC permission check
  try {
    const permError = await checkToolPermission(toolName, toolInput, auth);
    if (permError) {
      return jsonRpcError(id, -32603, permError);
    }
  } catch (err) {
    console.error('[MCP] Permission check failed for tool:', toolName, err);
    return jsonRpcError(id, -32000, 'Unable to verify permissions');
  }

  // Per-tool rate limit
  try {
    // #6476: the API key's org picks the toolRateLimitMultiplier (partner
    // fallback for an org-less partner-scope caller). The counter stays per
    // user per tool across orgs.
    const rateLimitErr = await checkToolRateLimit(toolName, toolRateLimitIdentity(auth), {
      orgId: apiKey?.orgId ?? auth.orgId ?? null,
      partnerId: apiKey?.partnerId ?? auth.partnerId ?? null,
    });
    if (rateLimitErr) {
      return jsonRpcError(id, -32000, rateLimitErr);
    }
  } catch (err) {
    console.error('[MCP] Tool rate limit check failed for:', toolName, err);
    return jsonRpcError(id, -32000, 'Unable to verify rate limits');
  }

  // By default every Tier 3 call (and every MCP_APPROVAL_REQUIRED_EXTRA_TOOLS
  // entry, floored to Tier 3) has already been denied by the
  // isMcpApprovalRequired gate above — user decision 2026-08-02, because MCP
  // has no interactive approval surface. Under the operator opt-in
  // MCP_UNATTENDED_TIER3_PRINCIPALS a Tier 3 call CAN reach this point, having
  // passed ai:execute, ai:execute_admin (production), the production
  // allowlist, RBAC and rate limits; it then runs through the fail-closed
  // Tier 3 ledger lifecycle below. Treat this block as reachable by Tier 3.

  // Authoritative execution org (MCP-OAUTH-05): for device-targeted tools this
  // is resolved from the TARGETED DEVICES via the org+site access gate — NOT
  // accessibleOrgIds[0] — so ledger, audit, and the handler all attribute to the
  // device's true org. Mixed-org device arrays / conflicting orgId / inaccessible
  // devices / org-pinned callers reaching outside their org are rejected here,
  // BEFORE any ledger or audit mutation. Non-device tools keep prior behavior.
  let executionOrgId: string | null;
  try {
    ({ orgId: executionOrgId } = await resolveMcpExecutionContext({
      auth, apiKey: apiKey ?? null, toolName, toolInput, proposalOrgId: proposalLookup?.proposalOrgId ?? null,
    }));
  } catch (err) {
    if (err instanceof McpExecutionOrgError) {
      const refusal = mcpExecutionOrgRpcError(err);
      return jsonRpcError(id, -32602, refusal.message, refusal.data);
    }
    console.error('[MCP] Failed to resolve execution org for tool:', toolName, err);
    return jsonRpcError(id, -32000, 'Unable to resolve execution organization');
  }
  if (fileAsIntent) {
    if (!executionOrgId || !apiKey) {
      return jsonRpcError(id, -32000, 'Unable to resolve execution organization');
    }
    return fileMcpActionIntent(id, { auth, apiKey, toolName, toolInput, executionOrgId, correlation, clientCapabilities, surface: options.surface }, tasksDeclared);
  }
  // Shared Tier 3 lifecycle (MCP-OAUTH-12): ledger (fail closed) → handler →
  // complete + uniform audit. The callback owns executeTool + the MCP response
  // shape (including the image content-block special case) and classifies its
  // own success/failure; the wrapper owns the ledger + audit for both outcomes.
  const execute = async (ledger: McpToolExecutionLedgerHandle | null): Promise<Tier3ExecutionOutcome> => {
    try {
      // #5022 W01: the AI-surface mint site for MCP. When a Tier 3 execution
      // ledger exists the origin comes from IT, because its `sessionId` is the
      // persisted `ai_sessions.id` the ledger just created -- never
      // `ctx.sessionId`, which is the MCP TRANSPORT session id and resolves to
      // no row at all.
      //
      // Tiers below 3 create no ledger, and some of them still reach the
      // device (`manage_processes` action 'list' dispatches `list_processes`).
      // They get a kind-only origin: `ai_assistant` with NO sessionId. That is
      // the truthful record -- an AI assistant decided, and there is no
      // persisted conversation row to point at -- and it keeps every MCP tool
      // attributable, which is what makes the fail-closed adapter safe to
      // apply uniformly. A synthesised uuid here would be a pointer to
      // nothing; `AiOriginRef.sessionId` is optional precisely for this.
      const toolAuth = {
        ...auth,
        aiOrigin: ledger?.aiOrigin ?? ({ kind: 'ai_assistant' } as const),
      };
      // Topology M4-D1 (#6000): MCP has no session anchor, so a topology tool
      // is confined to the API key's OWN site restriction — exactly one site —
      // and refused for an org-wide or multi-site key. Name-gated so every
      // other tool keeps the three-argument call.
      // #12140: a device note runs here at Tier 2 with no approval card, so it
      // takes the unattended-note bounds (deviceNoteBounds.ts). Name-gated the
      // same way.
      const noteContext = unattendedNoteWriteContext(toolName);
      // An unattended proposal run has no intent: it claims the proposal with
      // this ledger's id and records approval_method 'unattended_mcp_principal'.
      // No ledger means nothing to attribute the run to, so it is refused.
      let unattendedProposalRun: ToolExecutionContext['unattendedMcpProposalRun'];
      if (isProposalRun && unattendedPrincipal) {
        if (!ledger?.executionId || !approvalBypassPrincipal) {
          return {
            status: 'failure',
            error: new Error('unattended proposal run has no execution ledger'),
            response: jsonRpcError(id, -32000, 'Unable to record the unattended proposal run'),
          };
        }
        unattendedProposalRun = { claimId: ledger.executionId, principalRef: approvalBypassPrincipal };
      }
      const result = rewritePartnerWideRefusalForMcp(isTopologyAiToolName(toolName)
        ? await executeTool(toolName, toolInput, toolAuth, { topologyBinding: { kind: 'mcp_site_key' } })
        : unattendedProposalRun
          ? await executeTool(toolName, toolInput, toolAuth, { context: { unattendedMcpProposalRun: unattendedProposalRun } })
          : noteContext
            ? await executeTool(toolName, toolInput, toolAuth, { context: noteContext })
          : await executeTool(toolName, toolInput, toolAuth), auth);
      const safeResult = compactToolResultForChat(toolName, result);

      // #6408: a pure returned `{error}` is a tool-execution error, not a
      // successful call. Mirror the tenant (BYO MCP) path — `isError: true` on
      // the JSON-RPC result and `failure` on the ledger + audit — so clients
      // that branch on `isError` (as MCP intends) and the execution reports
      // both see the truth. The text block is unchanged: the client still
      // reads the tool's own redacted message.
      //
      // Classify on the RAW result as well as the redacted one. Today's
      // compaction tiers truncate an oversized error message but keep the
      // `{error}` shape, so safeResult alone would be enough; the raw check is
      // defence-in-depth against the `{summarized:true,…}` digest fallback,
      // which drops the top-level `error` key and would silently turn exactly
      // the failures with the most to say back into successes. The recorded
      // MESSAGE always comes from the redacted side, so nothing unredacted is
      // persisted to the ledger or the audit log.
      const returnedError = pureReturnedToolError(result) ?? pureReturnedToolError(safeResult);
      if (returnedError !== undefined) {
        return {
          status: 'failure',
          error: new Error(pureReturnedToolError(safeResult) ?? safeResult),
          response: jsonRpcResult(id, { content: [{ type: 'text', text: safeResult }], isError: true }),
        };
      }

      const structured = structuredFromSafeText(safeResult);

      // If result contains imageBase64, return it as an MCP image content block
      // so Claude can actually see the screenshot (instead of raw base64 in JSON text)
      let response: JsonRpcResponse;
      try {
        const parsed = JSON.parse(result);
        if (parsed.imageBase64 && typeof parsed.imageBase64 === 'string') {
          const { imageBase64, ...metadata } = parsed;
          const content: Array<Record<string, unknown>> = [
            { type: 'image', data: imageBase64, mimeType: `image/${parsed.format || 'jpeg'}` },
          ];
          if (Object.keys(metadata).length > 0) {
            content.push({ type: 'text', text: JSON.stringify(metadata) });
          }
          response = jsonRpcResult(id, { content });
        } else {
          response = jsonRpcResult(id, {
            content: [{ type: 'text', text: safeResult }],
            ...(structured ? { structuredContent: structured } : {}),
          });
        }
      } catch (err) {
        if (!(err instanceof SyntaxError)) {
          console.error('[MCP] Unexpected error parsing vision response:', err);
        }
        // Not JSON or no imageBase64 — fall through to text
        response = jsonRpcResult(id, {
          content: [{ type: 'text', text: safeResult }],
          ...(structured ? { structuredContent: structured } : {}),
        });
      }

      return { status: 'success', ledgerResult: safeResult, response };
    } catch (err) {
      // Typed caller-verification refusal: emit the gate's payload intact (no
      // message/stack, so nothing to sanitise) instead of a generic error.
      const refusal = callerRefusal(err);
      const message = refusal ? refusal.error : sanitizeThrownToolError(toolName, err);
      const safeError = compactToolResultForChat(toolName, JSON.stringify(refusal ?? { error: message }));
      return {
        status: 'failure',
        error: err,
        response: jsonRpcResult(id, { content: [{ type: 'text', text: safeError }], isError: true }),
      };
    }
  };

  return runMcpTier3Lifecycle(
    {
      audit: requestAuditSink(c),
      auth,
      principal: apiKey,
      correlation,
      orgId: executionOrgId,
      toolName,
      requestedToolName,
      tier,
      toolInput,
      approvalBypassPrincipal,
      unattendedProposal,
    },
    execute,
    tier3LifecycleResponses(id),
  );
}

/**
 * B-W04 (#6158, D-B25/D-B31): files the call as an `mcp_api` action intent
 * and answers with a NORMAL result (pending_approval). Nothing executes here.
 */
async function fileMcpActionIntent(
  id: string | number,
  args: {
    auth: AuthContext;
    apiKey: McpApiKeyContext;
    toolName: string;
    toolInput: Record<string, unknown>;
    executionOrgId: string;
    correlation: McpRequestCorrelation;
    clientCapabilities?: Record<string, unknown> | null;
    /** #12427: sealed into the state, which is then valid on this surface only. */
    surface: McpCallOptions['surface'];
  },
  /** B-W06 (#6160, D-B47): a live intent is answered with a CreateTaskResult. */
  tasksDeclared = false,
): Promise<JsonRpcResponse> {
  let outcome: Awaited<ReturnType<typeof McpIntentCreation.createMcpActionIntent>>;
  try {
    const { createMcpActionIntent, resolveMcpClientLabel } = await liveMcpIntentCreation();
    outcome = await createMcpActionIntent({
      auth: args.auth,
      apiKey: args.apiKey,
      toolName: args.toolName,
      toolInput: args.toolInput,
      executionOrgId: args.executionOrgId,
      correlationRequestId: args.correlation.requestId,
      clientLabel: await resolveMcpClientLabel(args.apiKey),
      appBaseUrl: mcpAppBaseUrl(),
    });
  } catch (err) {
    console.error('[MCP] Failed to file action intent for tool:', args.toolName, err);
    captureException(err);
    return jsonRpcError(id, -32000, 'Unable to file the action for approval');
  }
  if (outcome.kind === 'refused') {
    if (outcome.code === 'invalid_params') return jsonRpcError(id, -32602, 'Invalid params');
    return jsonRpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ error: outcome.message, code: outcome.code }) }],
      isError: true,
    });
  }
  if (outcome.kind === 'terminal_replay') return mcpActionStatusResult(id, outcome.status);
  // B-W04 (#6158, D-B32): a modern client that declared URL-mode elicitation
  // is pointed at the approval page through MRTR; everyone else polls.
  // Only a request still waiting for a decision is elicited; an already
  // approved / executing replay just reports its status.
  const originRef = mcpOriginRef(args.auth.principal);
  if (args.correlation.era === 'modern' && originRef && outcome.status.status === 'pending_approval'
    && declaresUrlElicitation(args.clientCapabilities)) {
    try {
      const requestState = sealMcpRequestState({
        a: outcome.status.actionId,
        p: originRef,
        m: 'tools/call',
        t: args.toolName,
        d: computeArgumentDigest(canonicalizeArguments(args.toolInput)),
        w: args.surface === 'call_tool' ? 1 : 0,
      }, mcpRequestStateKey(), Math.floor(Date.now() / 1000));
      return jsonRpcResult(id, buildApprovalInputRequiredResult(outcome.status, requestState));
    } catch (err) {
      // The intent is already filed: never turn that into an error. The
      // client still gets the pollable pending result (or its task).
      console.error('[MCP] Failed to seal approval requestState; answering pending_approval:', err);
      captureException(err);
    }
  }
  // B-W06 (#6160, D-B51): a Tasks-declaring modern client gets a task handle
  // for the live intent — no URL elicitation applies, an approved/executing
  // replay, or a sealing failure. Built from the committed row (reloaded), so
  // tasks/get already resolves; a failed or empty reload keeps the pending
  // result: a filed intent never becomes an error.
  if (tasksDeclared && args.correlation.era === 'modern') {
    try {
      const task = await loadOwnedMcpTask(args.auth, outcome.status.actionId);
      if (task) return jsonRpcResult(id, buildCreateTaskResult(task));
      // The intent was just filed or replayed by this credential, so a null
      // reload means a read-your-writes or ownership-predicate defect.
      captureMessage('MCP task reload found no owned intent right after filing; answered pending_approval', {
        eventCode: 'mcp_task_reload_missing',
        level: 'warning',
      });
    } catch (err) {
      console.error('[MCP] Failed to build the task for a filed intent; answering pending_approval:', err);
      captureException(err);
    }
  }
  return jsonRpcResult(id, buildPendingApprovalResult(outcome.status));
}

/** B-W06 (#6160, D-B52): the knobs for one projection, budgeted on the caller's live count. */
async function mcpTaskKnobsFor(auth: AuthContext): Promise<Parameters<typeof toMcpTask>[2]> {
  const { countLiveMcpIntentsForOrigin } = await liveMcpIntentCreation();
  // The live count only tunes pollIntervalMs. A failed count must not fail a
  // read the ownership load already answered (get_action_status has no such
  // dependency): degrade to the base intervals, and report it.
  let liveCount = 0;
  try {
    liveCount = await countLiveMcpIntentsForOrigin(auth);
  } catch (err) {
    console.error('[MCP] Failed to count live intents for the task poll budget; using base intervals:', err);
    captureException(err);
  }
  return {
    pendingPollMs: mcpTaskPendingPollIntervalMs(),
    runningPollMs: mcpTaskPollIntervalMs(),
    ttlGraceMs: mcpTaskTtlGraceMs(),
    liveCount,
    perMinuteLimit: mcpMessageRateLimitPerMinute(),
  };
}

/** B-W06 (#6160, D-B48): the caller's own task (ownership = loadOwnedMcpIntent), or null. */
async function loadOwnedMcpTask(auth: AuthContext, taskId: unknown): Promise<McpTask | null> {
  const { loadOwnedMcpIntent } = await liveMcpIntentCreation();
  const intent = await loadOwnedMcpIntent(auth, taskId);
  if (!intent) return null;
  return toMcpTask(intent, mcpAppBaseUrl(), await mcpTaskKnobsFor(auth));
}

function isCreateTaskResponse(response: JsonRpcResponse): boolean {
  const result = response.result as Record<string, unknown> | undefined;
  return !!result && result.resultType === 'task';
}

/** URL mode only: `elicitation: {}` (form-only) or anything else never qualifies. */
function declaresUrlElicitation(caps: Record<string, unknown> | null | undefined): boolean {
  const elicitation = caps?.elicitation;
  if (!elicitation || typeof elicitation !== 'object' || Array.isArray(elicitation)) return false;
  const url = (elicitation as Record<string, unknown>).url;
  return !!url && typeof url === 'object' && !Array.isArray(url);
}

/** In-process count of bounded approval waits per origin credential (D-B32). */
const approvalWaitsByOrigin = new Map<string, number>();

/**
 * B-W04 (#6158, D-B32): the retry of a `tools/call` that answered
 * `input_required`. Verifies the sealed `requestState` (size/shape,
 * signature, bound credential, method, tool, argument digest, expiry), then
 * ownership, then acts on `inputResponses.breeze_approval`: accept waits a
 * bounded time for a terminal outcome, decline cancels, cancel/absent
 * reports the current status. Never creates an intent, never charges the
 * per-tool rate limit, and renders only through toMcpActionStatus.
 */
async function handleToolsCallContinuation(
  id: string | number,
  params: Record<string, unknown>,
  auth: AuthContext,
  scopes: string[],
  apiKey: McpApiKeyContext | undefined,
  c: Context | undefined,
  toolName: string,
  /** B-W06 (#6160, D-B51): a still-live outcome is answered with a CreateTaskResult. */
  tasksDeclared: boolean,
  /** #12427: how this retry arrived; a state opens only on the surface that issued it. */
  surface: McpCallOptions['surface'],
): Promise<JsonRpcResponse> {
  const callerRef = canOwnMcpIntents(auth, apiKey) ? mcpOriginRef(auth.principal) : null;
  const invalid = () => jsonRpcError(id, -32602, 'Invalid params', { reason: 'invalid_request_state' });
  if (!callerRef) return invalid();

  const opened = openMcpRequestState(params.requestState, mcpRequestStateKey(), Math.floor(Date.now() / 1000));
  if (!opened.ok && opened.reason === 'invalid_request_state') return invalid();
  const { payload } = opened;
  const toolInput = (params.arguments ?? {}) as Record<string, unknown>;
  // Every binding (credential, method, tool, arguments, surface) is checked
  // before the payload's action id is ever exposed — an expired state reveals
  // it only to the same credential, for the same call, on the same surface. A
  // state sealed before the surface byte existed is a direct one (#12427).
  if (payload.p !== callerRef || payload.m !== 'tools/call' || payload.t !== toolName
    || payload.d !== computeArgumentDigest(canonicalizeArguments(toolInput))
    || (payload.w ?? 0) !== (surface === 'call_tool' ? 1 : 0)) {
    return invalid();
  }
  if (!opened.ok) {
    return jsonRpcError(id, -32602, 'Invalid params', { reason: 'request_state_expired', actionId: payload.a });
  }

  const responses = params.inputResponses;
  let action: 'accept' | 'decline' | 'cancel' | undefined;
  if (responses !== undefined) {
    if (!responses || typeof responses !== 'object' || Array.isArray(responses)) {
      return jsonRpcError(id, -32602, 'Invalid params', { reason: 'invalid_input_responses' });
    }
    const answer = (responses as Record<string, unknown>).breeze_approval;
    if (answer !== undefined) {
      const a = answer && typeof answer === 'object' && !Array.isArray(answer)
        ? (answer as Record<string, unknown>).action
        : undefined;
      if (a !== 'accept' && a !== 'decline' && a !== 'cancel') {
        return jsonRpcError(id, -32602, 'Invalid params', { reason: 'invalid_input_responses' });
      }
      action = a;
    }
  }
  if (action === 'decline' && !scopes.includes('ai:write') && !scopes.includes('ai:execute')) {
    return jsonRpcError(id, -32603, `Tool "${MCP_CANCEL_ACTION_TOOL_NAME}" requires ai:write scope`, INSUFFICIENT_SCOPE_WRITE);
  }

  try {
    const { loadOwnedMcpIntent, cancelOwnedMcpIntent } = await liveMcpIntentCreation();
    const intent = await loadOwnedMcpIntent(auth, payload.a);
    if (!intent) return jsonRpcError(id, -32602, 'Action not found', MCP_ACTION_NOT_FOUND);
    const base = mcpAppBaseUrl();

    if (action === 'decline') {
      const outcome = await cancelOwnedMcpIntent(auth, intent.id, base);
      if (outcome.kind === 'not_found') return jsonRpcError(id, -32602, 'Action not found', MCP_ACTION_NOT_FOUND);
      return mcpActionStatusResult(id, outcome.status, { outcome: outcome.kind });
    }

    let row: McpTaskIntentRow = intent;
    let current = toMcpActionStatus(intent, base);
    if (action === 'accept' && (current.status === 'pending_approval' || current.status === 'in_progress')) {
      const inFlight = approvalWaitsByOrigin.get(callerRef) ?? 0;
      if (inFlight < mcpApprovalWaitsPerPrincipal()) {
        approvalWaitsByOrigin.set(callerRef, inFlight + 1);
        const signal = c?.req.raw.signal;
        try {
          const { waitForIntentTerminalOutcome } = await import('../services/actionIntents/intentService');
          // Ownership was asserted above; no DB transaction is held across the wait.
          await runOutsideDbContext(() => waitForIntentTerminalOutcome(intent.id, mcpApprovalWaitMs(), signal));
        } catch (err) {
          // A failed wait is not a failed action: fall through to the re-read
          // so the caller still gets the real status.
          console.error('[MCP] approval wait failed; re-reading the status:', err);
          captureException(err);
        } finally {
          const left = (approvalWaitsByOrigin.get(callerRef) ?? 1) - 1;
          if (left <= 0) approvalWaitsByOrigin.delete(callerRef);
          else approvalWaitsByOrigin.set(callerRef, left);
        }
        if (!signal?.aborted) {
          const fresh = await loadOwnedMcpIntent(auth, intent.id);
          if (!fresh) return jsonRpcError(id, -32602, 'Action not found', MCP_ACTION_NOT_FOUND);
          row = fresh;
          current = toMcpActionStatus(fresh, base);
        }
      }
    }

    if (current.status === 'pending_approval' || current.status === 'in_progress') {
      // The MRTR cycle ends here: a Tasks-declaring client gets the task
      // (built from the same row), everyone else polls get_action_status.
      if (tasksDeclared) {
        return jsonRpcResult(id, buildCreateTaskResult(toMcpTask(row, base, await mcpTaskKnobsFor(auth))));
      }
      return jsonRpcResult(id, buildPendingApprovalResult(current));
    }
    return jsonRpcResult(id, buildTerminalActionResult(current));
  } catch (err) {
    console.error('[MCP] approval continuation failed:', err);
    captureException(err);
    return jsonRpcError(id, -32000, 'Unable to read the action status');
  }
}

/** get_action_status — tier 1 (the ai:read preflight already ran). */
async function handleActionStatusCall(
  id: string | number,
  auth: AuthContext,
  apiKey: McpApiKeyContext | undefined,
  args: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  if (!canOwnMcpIntents(auth, apiKey)) return jsonRpcError(id, -32602, 'Action not found', MCP_ACTION_NOT_FOUND);
  try {
    const { loadOwnedMcpIntent } = await liveMcpIntentCreation();
    const intent = await loadOwnedMcpIntent(auth, args.actionId);
    if (!intent) return jsonRpcError(id, -32602, 'Action not found', MCP_ACTION_NOT_FOUND);
    return mcpActionStatusResult(id, toMcpActionStatus(intent, mcpAppBaseUrl()));
  } catch (err) {
    console.error('[MCP] get_action_status failed:', err);
    return jsonRpcError(id, -32000, 'Unable to read the action status');
  }
}

/** cancel_action — tier 2 (ai:write); reports the actual CAS outcome. */
async function handleCancelActionCall(
  id: string | number,
  auth: AuthContext,
  scopes: string[],
  apiKey: McpApiKeyContext | undefined,
  args: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  if (!scopes.includes('ai:write') && !scopes.includes('ai:execute')) {
    return jsonRpcError(id, -32603, `Tool "${MCP_CANCEL_ACTION_TOOL_NAME}" requires ai:write scope`, INSUFFICIENT_SCOPE_WRITE);
  }
  if (!canOwnMcpIntents(auth, apiKey)) return jsonRpcError(id, -32602, 'Action not found', MCP_ACTION_NOT_FOUND);
  try {
    const { cancelOwnedMcpIntent } = await liveMcpIntentCreation();
    const outcome = await cancelOwnedMcpIntent(auth, args.actionId, mcpAppBaseUrl());
    if (outcome.kind === 'not_found') return jsonRpcError(id, -32602, 'Action not found', MCP_ACTION_NOT_FOUND);
    return mcpActionStatusResult(id, outcome.status, { outcome: outcome.kind });
  } catch (err) {
    console.error('[MCP] cancel_action failed:', err);
    return jsonRpcError(id, -32000, 'Unable to cancel the action');
  }
}

/** The UUID shape loadOwnedMcpIntent accepts; the only taskId shape ever audited. */
const MCP_TASK_ID_AUDIT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * B-W06 (#6160, D-B51): `tasks/get` / `tasks/update` / `tasks/cancel`. A task
 * id is a name, never a capability: every call re-runs the same gates as
 * get_action_status / cancel_action, in this order —
 *   1. the ai:read preflight (already ran before dispatch);
 *   2. this request declares the Tasks extension, else -32021 (no DB read);
 *   3. taskId is a string of ≤ 64 chars, else not-found;
 *   4. canOwnMcpIntents, else not-found;
 *   5. tasks/cancel: ai:write or ai:execute (the exact cancel_action error);
 *   6. tasks/update: inputResponses, when present, is a plain object;
 *   7. loadOwnedMcpIntent / cancelOwnedMcpIntent — null → not-found;
 *   8. act.
 * Unknown, foreign and malformed ids all get the same not-found body. An
 * infrastructure failure is the get_action_status / cancel_action -32000
 * body, never an empty ack. The only intent write is cancelOwnedMcpIntent.
 */
async function handleTasksRequest(
  method: 'tasks/get' | 'tasks/update' | 'tasks/cancel',
  id: string | number,
  params: Record<string, unknown>,
  auth: AuthContext,
  scopes: string[],
  apiKey: McpApiKeyContext | undefined,
  ctx: McpDispatchContext,
): Promise<JsonRpcResponse> {
  const taskNotFound = () => jsonRpcError(id, -32602, 'Task not found', MCP_TASK_NOT_FOUND);
  const taskId = params.taskId;
  // D-B53: bounded, server-validated — never arbitrary caller text.
  if (typeof taskId === 'string' && MCP_TASK_ID_AUDIT_RE.test(taskId)) ctx.auditExtras.taskId = taskId.toLowerCase();

  if (!(await ctx.resolveClientExtensions()).tasks) {
    return jsonRpcError(id, MCP_CAPABILITY_REQUIRED, 'Tasks extension required', buildTasksExtensionRequiredData());
  }
  if (typeof taskId !== 'string' || taskId.length > MCP_TASK_ID_MAX_CHARS) return taskNotFound();
  if (!canOwnMcpIntents(auth, apiKey)) return taskNotFound();
  if (method === 'tasks/cancel' && !scopes.includes('ai:write') && !scopes.includes('ai:execute')) {
    return jsonRpcError(id, -32603, `Tool "${MCP_CANCEL_ACTION_TOOL_NAME}" requires ai:write scope`, INSUFFICIENT_SCOPE_WRITE);
  }
  if (method === 'tasks/update') {
    const responses = params.inputResponses;
    if (responses !== undefined && (!responses || typeof responses !== 'object' || Array.isArray(responses))) {
      return jsonRpcError(id, -32602, 'Invalid params', { reason: 'invalid_input_responses' });
    }
  }

  if (method === 'tasks/cancel') {
    try {
      const { cancelOwnedMcpIntent } = await liveMcpIntentCreation();
      // Cooperative (SEP-2663): cancelled and not_cancellable (already
      // running or finished) both ack; tasks/get then reports the real end.
      const outcome = await cancelOwnedMcpIntent(auth, taskId, mcpAppBaseUrl());
      if (outcome.kind === 'not_found') return taskNotFound();
      return jsonRpcResult(id, {});
    } catch (err) {
      console.error('[MCP] tasks/cancel failed:', err);
      captureException(err);
      return jsonRpcError(id, -32000, 'Unable to cancel the action');
    }
  }

  try {
    if (method === 'tasks/update') {
      // No input request is ever outstanding (D-B49), so the keys are ignored
      // once the caller has proved ownership.
      const { loadOwnedMcpIntent } = await liveMcpIntentCreation();
      if (!(await loadOwnedMcpIntent(auth, taskId))) return taskNotFound();
      return jsonRpcResult(id, {});
    }
    const task = await loadOwnedMcpTask(auth, taskId);
    if (!task) return taskNotFound();
    return jsonRpcResult(id, task);
  } catch (err) {
    console.error(`[MCP] ${method} failed:`, err);
    captureException(err);
    return jsonRpcError(id, -32000, 'Unable to read the action status');
  }
}

function handleWhoamiCall(
  id: string | number,
  auth: AuthContext,
  scopes: string[],
  domainGrant: McpDomainGrant,
  toolListMode: ResolvedMcpToolListMode,
  apiKey?: McpApiKeyContext,
): JsonRpcResponse {
  const name = (apiKey as { name?: unknown } | undefined)?.name;
  const principal = apiKey?.oauthGrantId
    ? { kind: 'oauth' as const, id: apiKey.oauthGrantId, clientId: apiKey.oauthClientId ?? null }
    : apiKey?.partnerServicePrincipalId
      ? { kind: 'partner_service_principal' as const, id: apiKey.partnerServicePrincipalId, clientId: null }
      : { kind: 'api_key' as const, id: apiKey?.id ?? 'unknown', clientId: null };
  const unattendedPrincipal = isUnattendedTier3PrincipalOverMcp(apiKey);
  const result = buildWhoamiResult({
    principal: { ...principal, name: typeof name === 'string' ? name : null },
    tenant: {
      scope: auth.scope === 'partner' ? 'partner' : 'organization',
      partnerId: auth.partnerId ?? apiKey?.partnerId ?? null,
      orgId: auth.orgId ?? apiKey?.orgId ?? null,
    },
    scopes: scopes.filter((scope) => scope.startsWith('ai:')),
    domainGrant,
    approvalGate: (() => {
      // B-W04 (#6158, D-B34): tier3RequiresWebApp is kept one release as a
      // deprecated mirror of tier3 === 'web_app_only'.
      const tier3 = unattendedPrincipal
        ? 'unattended' as const
        : mcpTier3IntentsEnabled() && canOwnMcpIntents(auth, apiKey) ? 'approval_intent' as const : 'web_app_only' as const;
      return { tier3, tier3RequiresWebApp: tier3 === 'web_app_only', unattendedPrincipal };
    })(),
    mfaGatedActionsUnavailable: mfaGateRefusesCaller(auth),
    toolListMode,
  });
  return jsonRpcResult(id, {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
  });
}

/**
 * `tools/call` dispatch for a tenant (BYO MCP) tool — Task A10. Mirrors the
 * core `handleToolsCall` path's order of checks (resolve → MCP approval gate
 * → scope gates → RBAC → rate limit → execute → audit), except that the
 * execution org is resolved BEFORE the tool itself (#6046): it is the
 * access-checked target org the tenant resolver needs to see org-owned tools.
 * Checks run against the tenant descriptor's own tier and the tenant
 * (`toolSources/*`) guardrail adapters rather than the core registry's.
 *
 * Tier 3 external tools are denied over MCP exactly like a core Tier 3 tool
 * (`isMcpApprovalRequired`) — this transport has no interactive approval
 * surface; PR B's action-intents flow does not extend to MCP.
 */
async function handleTenantToolCall(
  id: string | number,
  toolName: string,
  toolInput: Record<string, unknown>,
  auth: AuthContext,
  scopes: string[],
  domainGrant: McpDomainGrant,
  apiKey: McpApiKeyContext | undefined,
  c: Context | undefined,
  correlation: McpRequestCorrelation,
): Promise<JsonRpcResponse> {
  // B-W02 (#6156): tenant tools are the `integrations` domain. Checked first,
  // before any resolution: the answer depends only on the name SHAPE, so it
  // reveals nothing about which tenant tools exist.
  if (!isDomainGranted(domainGrant, MCP_TENANT_TOOL_DOMAIN)) {
    const denial = buildDomainNotGrantedError(toolName, MCP_TENANT_TOOL_DOMAIN);
    return jsonRpcError(id, denial.code, denial.message, denial.data);
  }

  // Authoritative execution org — same resolver core tools use. Tenant tools
  // have no `deviceArgs` of their own, so device-target resolution is a no-op
  // and this always falls back to the attribution-only path. Resolved FIRST
  // (#6046) because it is also the access-checked `targetOrgId` the tenant
  // resolver needs to see org-owned tools under a partner-scoped session; the
  // dispatch-time reload in executeTenantToolDetailed re-applies the same org.
  let executionOrgId: string | null;
  try {
    ({ orgId: executionOrgId } = await resolveMcpExecutionContext({
      auth,
      apiKey: apiKey ?? null,
      toolName,
      toolInput,
      deviceArgsForTool: async () => undefined,
    }));
  } catch (err) {
    if (err instanceof McpExecutionOrgError) {
      return jsonRpcError(id, -32602, 'Invalid params');
    }
    console.error('[MCP] Failed to resolve execution org for tenant tool:', toolName, err);
    return jsonRpcError(id, -32000, 'Unable to resolve execution organization');
  }

  const d = await liveResolveTenantToolByName(auth, toolName, executionOrgId);
  if (!d) {
    // #6102: distinguish "genuinely unknown/inaccessible" (still the same
    // -32602 below — no existence oracle for a caller without access) from
    // "exists, caller has access, but its source isn't active right now".
    // Never echoes the source's raw lastError text over this transport: an
    // MCP caller (an AI agent / API key) has no guarantee of tool_sources:read
    // the way the web Test drawer route does, so only the status token goes
    // out, not the free-text error a healthcheck route would show a human.
    // Same defensive shape as the permission/rate-limit/org-resolution checks
    // below: a throwing health lookup (DB blip) must not silently fall through
    // to the "genuinely unknown" -32602 — that would misreport an operational
    // hiccup as "this tool doesn't exist", which is worse than the original
    // bug for debugging. Logged with toolName, same as every sibling catch in
    // this function.
    let health: { found: boolean; sourceStatus?: 'active' | 'error' | 'disabled' };
    try {
      health = await liveResolveTenantToolHealthByName(auth, toolName, executionOrgId);
    } catch (err) {
      console.error('[MCP] Tenant tool health check failed for:', toolName, err);
      return jsonRpcError(id, -32000, 'Unable to verify tool availability');
    }
    if (health.found && health.sourceStatus !== 'active') {
      return jsonRpcError(id, -32000, `Tool "${toolName}" is temporarily unavailable (source is ${health.sourceStatus}).`, {
        code: 'tool_source_unavailable',
        sourceStatus: health.sourceStatus,
      });
    }
    return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
  }
  const tier = d.tier;

  // Same unconditional interactive-approval-only gate as core (see
  // MCP_APPROVAL_REQUIRED_EXTRA_TOOLS's block comment) — checked BEFORE the
  // scope gates below, same as core. The MCP_UNATTENDED_TIER3_PRINCIPALS opt-in is
  // deliberately NOT honored here: tenant tools execute outside the shared
  // fail-closed Tier 3 ledger lifecycle (runTier3ToolLifecycle), so tier-3
  // tenant tools stay approval-only until they are routed through it.
  if (isMcpApprovalRequired(toolName, tier)) {
    return jsonRpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify(MCP_APPROVAL_REQUIRED_ERROR) }],
      isError: true,
    });
  }

  const hasExecute = scopes.includes('ai:execute');
  const requireExecuteAdmin = shouldRequireExecuteAdminInProd();
  const hasExecuteAdmin = scopes.includes('ai:execute_admin');
  const hasWrite = hasExecute || scopes.includes('ai:write');

  if (tier >= 3 && !hasExecute) {
    return jsonRpcError(id, -32603, `Tool "${toolName}" requires ai:execute scope`, INSUFFICIENT_SCOPE_EXECUTE);
  }
  if (tier >= 3 && requireExecuteAdmin && !hasExecuteAdmin) {
    return jsonRpcError(id, -32603, `Tool "${toolName}" requires ai:execute_admin scope in production`);
  }
  if (tier === 2 && !hasWrite) {
    return jsonRpcError(id, -32603, `Tool "${toolName}" requires ai:write scope`, INSUFFICIENT_SCOPE_WRITE);
  }
  // RBAC permission check
  try {
    const permError = await checkPermissionRequirements(auth, [tenantToolPermissionRequirement(tier)]);
    if (permError) {
      return jsonRpcError(id, -32603, permError);
    }
  } catch (err) {
    console.error('[MCP] Permission check failed for tenant tool:', toolName, err);
    return jsonRpcError(id, -32000, 'Unable to verify permissions');
  }

  // Per-source rate limit
  try {
    const rateLimitErr = await checkTenantToolRateLimit(d, toolRateLimitIdentity(auth));
    if (rateLimitErr) {
      return jsonRpcError(id, -32000, rateLimitErr);
    }
  } catch (err) {
    console.error('[MCP] Tenant tool rate limit check failed for:', toolName, err);
    return jsonRpcError(id, -32000, 'Unable to verify rate limits');
  }

  const startTime = Date.now();
  const { isError, text: resultText } = await liveExecuteTenantToolDetailed(d, toolInput, auth, {
    surface: 'mcp',
    orgId: executionOrgId,
    actor: apiKey ? { kind: 'api_key', id: apiKey.id } : undefined,
  });

  writeMcpToolAuditEvent(requestAuditSink(c), {
    principal: apiKey,
    auth,
    correlation,
    orgId: executionOrgId,
    toolName,
    tier,
    toolInput,
    durationMs: Date.now() - startTime,
    status: isError ? 'failure' : 'success',
    result: resultText,
  });

  // Tenant execution already redacts source credentials from resultText.
  const structured = isError ? undefined : structuredFromSafeText(resultText);
  return jsonRpcResult(id, {
    content: [{ type: 'text', text: resultText }],
    ...(structured ? { structuredContent: structured } : {}),
    ...(isError ? { isError: true } : {}),
  });
}

/**
 * W5 PR C (#5220): a `flow__<slug>` call (services/flows/mcpFlowTools.ts owns
 * the live resolution, the tier gate and the run start; this maps it to
 * JSON-RPC). Flag off / unknown / invisible ⇒ exactly the unknown-tool error
 * (no existence oracle). Tier 3 ⇒ the standard approval-required result,
 * never lifted by MCP_UNATTENDED_TIER3_PRINCIPALS. RBAC (automations
 * read/write) and run_flow's rate-limit counter apply before any run exists.
 */
async function handleFlowToolCall(
  id: string | number,
  toolName: string,
  toolInput: Record<string, unknown>,
  auth: AuthContext,
  scopes: string[],
  domainGrant: McpDomainGrant,
  apiKey: McpApiKeyContext | undefined,
  c: Context | undefined,
  correlation: McpRequestCorrelation,
): Promise<JsonRpcResponse> {
  const unknown = () => jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
  if (isToolEnvGatedOff(toolName)) return unknown();
  const domain = mcpToolDomain('list_flows');
  if (!isDomainGranted(domainGrant, domain)) {
    const denial = buildDomainNotGrantedError(toolName, domain);
    return jsonRpcError(id, denial.code, denial.message, denial.data);
  }

  let executionOrgId: string | null;
  try {
    ({ orgId: executionOrgId } = await resolveMcpExecutionContext({
      auth,
      apiKey: apiKey ?? null,
      toolName,
      toolInput,
      deviceArgsForTool: async () => undefined,
    }));
  } catch (err) {
    if (err instanceof McpExecutionOrgError) return jsonRpcError(id, -32602, 'Invalid params');
    console.error('[MCP] Failed to resolve execution org for flow tool:', toolName, err);
    return jsonRpcError(id, -32000, 'Unable to resolve execution organization');
  }

  const startTime = Date.now();
  let outcome: Awaited<ReturnType<typeof callMcpFlowTool>>;
  try {
    outcome = await callMcpFlowTool(toolName, toolInput, auth, scopes, executionOrgId, async (tier) => {
      const permError = await checkPermissionRequirements(auth, [{ resource: 'automations', action: tier === 1 ? 'read' : 'write' }]);
      if (permError) return permError;
      return checkToolRateLimit('run_flow', toolRateLimitIdentity(auth), {
        orgId: apiKey?.orgId ?? auth.orgId ?? null,
        partnerId: apiKey?.partnerId ?? auth.partnerId ?? null,
      });
    });
  } catch (err) {
    console.error('[MCP] Flow tool call failed:', toolName, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined,
      { flow_site: 'mcp.flow_tool_call', ...(executionOrgId ? { org_id: executionOrgId } : {}) }, { fingerprint: ['flow', 'mcp.flow_tool_call'] });
    return jsonRpcError(id, -32000, 'Unable to start the flow');
  }

  switch (outcome.kind) {
    case 'unknown':
      return unknown();
    case 'approval_required':
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(MCP_APPROVAL_REQUIRED_ERROR) }],
        isError: true,
      });
    case 'scope_required':
      return jsonRpcError(id, -32603, `Tool "${toolName}" requires ai:write scope`, INSUFFICIENT_SCOPE_WRITE);
    case 'refused':
      return jsonRpcError(id, -32603, outcome.message);
    case 'result': {
      writeMcpToolAuditEvent(requestAuditSink(c), {
        principal: apiKey,
        auth,
        correlation,
        orgId: executionOrgId,
        toolName,
        tier: outcome.tier,
        toolInput,
        durationMs: Date.now() - startTime,
        status: outcome.isError ? 'failure' : 'success',
        result: outcome.text,
      });
      const structured = outcome.isError ? undefined : structuredFromSafeText(outcome.text);
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: outcome.text }],
        ...(structured ? { structuredContent: structured } : {}),
        ...(outcome.isError ? { isError: true } : {}),
      });
    }
  }
}

/**
 * Test-only direct access to the JSON-RPC `tools/list` / `tools/call`
 * handlers, bypassing the HTTP + API-key/bearer transport layer entirely.
 * Lets Task 7b's org-install-gate tests inject a controlled `AuthContext`
 * without mocking the whole auth middleware stack — mirrors the existing
 * `__loadMcpBootstrapForTests` test-only export above.
 */
export const __handleToolsListForTests = handleToolsList;
export const __handleToolsCallForTests = handleToolsCall;
export const __isMcpApprovalRequiredForTests = isMcpApprovalRequired;
/**
 * Test-only direct access to the bootstrap authTool dispatcher. `tools/call`
 * now returns MCP_APPROVAL_REQUIRED before reaching it (bootstrap tools are
 * fixed Tier 3 and this transport has no interactive approval surface), so the
 * dispatcher is unreachable over HTTP. Its RBAC-before-ledger ordering,
 * fail-closed ledger and uniform-audit behaviour are still contracts worth
 * pinning — both because the code is still shipped and because it is what an
 * approval surface would re-attach to — so the lifecycle suite drives it here
 * instead of through a request that can never arrive.
 */
export const __dispatchBootstrapAuthToolForTests = dispatchBootstrapAuthTool;
/**
 * Test-only direct access to `handleJsonRpc` itself (rather than a single
 * handler) — needed to observe its top-level try/catch, which is what turns
 * an org-install reader's rejection into the -32000 JSON-RPC envelope a real
 * client receives. `__handleToolsListForTests`/`__handleToolsCallForTests`
 * above call the handler directly and so, deliberately, let a reader
 * rejection propagate as a rejected promise instead (see the "PROPAGATE"
 * comments at the org-install gates above) — this export is for the tests
 * that need to see the CAUGHT, client-facing shape instead.
 */
export const __handleJsonRpcForTests = handleJsonRpc;

type Tier3ExecutionOutcome = McpTier3ExecutionOutcome<JsonRpcResponse>;

/** The JSON-RPC bodies the shared lifecycle returns when it cannot dispatch. */
function tier3LifecycleResponses(id: string | number) {
  return {
    ledgerUnavailable: () => jsonRpcError(id, -32000, 'Unable to create MCP tool execution ledger'),
    unexpectedThrow: () => jsonRpcError(id, -32000, 'Tool execution failed'),
  };
}

/**
 * Bootstrap handlers return best-effort results: `send_deployment_invites`
 * reports per-invite `failures`, `configure_defaults` reports per-step `errors`.
 * A non-throwing result carrying any such entries is a PARTIAL FAILURE, not a
 * success — classify it explicitly so the shared ledger/audit records the true
 * outcome rather than treating every non-throw as success.
 */
export function classifyBootstrapToolResult(result: unknown): 'success' | 'failure' {
  if (result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    if (Array.isArray(r.failures) && r.failures.length > 0) return 'failure';
    if (Array.isArray(r.errors) && r.errors.length > 0) return 'failure';
  }
  return 'success';
}

function bootstrapPartialFailureError(result: unknown): Error {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const failures = Array.isArray(r.failures) ? r.failures.length : 0;
  const errors = Array.isArray(r.errors) ? r.errors.length : 0;
  const parts: string[] = [];
  if (failures > 0) parts.push(`${failures} recipient failure(s)`);
  if (errors > 0) parts.push(`${errors} step error(s)`);
  return new Error(`bootstrap partial failure: ${parts.join(', ') || 'unknown'}`);
}

// ============================================
// Bootstrap authTool dispatch (authed path)
// ============================================

/**
 * Dispatch a bootstrap authTool (e.g. send_deployment_invites) from the authed
 * MCP path. Enforces the same scope/payment/allowlist gates as a tier-3 aiTool,
 * then builds a BootstrapContext from the API key + Hono request and invokes
 * the handler with the tool's own Zod-validated input.
 *
 * Errors are mapped 1:1 with the unauth bootstrap dispatch so callers see a
 * consistent shape whether they hit the pre- or post-activation path.
 */
async function dispatchBootstrapAuthTool(
  id: string | number,
  tool: BootstrapTool<any, any>,
  toolInput: Record<string, unknown>,
  auth: AuthContext,
  scopes: string[],
  apiKey: McpApiKeyContext | undefined,
  c: Context | undefined,
  correlation: McpRequestCorrelation,
): Promise<JsonRpcResponse> {
  const hasExecute = scopes.includes('ai:execute');
  const requireExecuteAdmin = shouldRequireExecuteAdminInProd();
  const hasExecuteAdmin = scopes.includes('ai:execute_admin');

  if (!hasExecute) {
    return jsonRpcError(
      id,
      -32603,
      `Tool "${tool.definition.name}" requires ai:execute scope`,
    );
  }
  if (requireExecuteAdmin && !hasExecuteAdmin) {
    return jsonRpcError(
      id,
      -32603,
      `Tool "${tool.definition.name}" requires ai:execute_admin scope in production`,
    );
  }
  if (
    process.env.NODE_ENV === 'production' &&
    !isExecuteToolAllowedInProd(tool.definition.name)
  ) {
    return jsonRpcError(
      id,
      -32603,
      `Tool "${tool.definition.name}" is not in MCP_EXECUTE_TOOL_ALLOWLIST for production`,
    );
  }

  // Product RBAC (MCP-OAUTH-11): bootstrap authTools carry a TOOL_PERMISSIONS
  // mapping and are gated exactly like ordinary tools/call tools. This applies
  // REGARDLESS of MCP_REQUIRE_EXECUTE_ADMIN — that lever is an ADDITIONAL
  // production gate above, not a replacement for product permissions. Checked
  // BEFORE the Zod parse, the ledger, and the handler, so a denial never records
  // a ledger row or mutates anything (reject precedes ledger).
  try {
    const permError = await checkToolPermission(tool.definition.name, toolInput, auth);
    if (permError) {
      return jsonRpcError(id, -32603, permError);
    }
  } catch (err) {
    console.error('[MCP] Permission check failed for bootstrap tool:', tool.definition.name, err);
    return jsonRpcError(id, -32000, 'Unable to verify permissions');
  }

  // Validate via the tool's own Zod schema (mirrors handleBootstrapToolsCall).
  const parsed = tool.definition.inputSchema.safeParse(toolInput);
  if (!parsed.success) {
    return jsonRpcError(id, -32602, 'Invalid arguments', parsed.error.flatten());
  }

  if (!apiKey || !auth.partnerId) {
    return jsonRpcError(
      id,
      -32603,
      'Bootstrap authTool requires an authenticated session with a resolvable partner.',
    );
  }

  // Partner-scoped OAuth tokens correctly carry org_id=null because partner
  // admins span every org under their partner. Bootstrap authTools (e.g.
  // send_deployment_invites) still need a concrete orgId to write into.
  // Fall back to the partner's first-created org — same convention used by
  // configure_defaults / send_deployment_invites elsewhere. X-API-Key callers
  // already have apiKey.orgId set; this block only fires for OAuth bearers.
  // The default comes from the caller's own organization list, so an
  // organization outside it (including one that blocks the caller's OAuth
  // client) is never written into.
  let resolvedOrgId = apiKey.orgId;
  if (resolvedOrgId && !auth.canAccessOrg(resolvedOrgId)) {
    return jsonRpcError(id, -32603, 'No organization is available to this connection for bootstrap authTools.');
  }
  if (!resolvedOrgId) {
    if (auth.accessibleOrgIds && auth.accessibleOrgIds.length === 0) {
      return jsonRpcError(id, -32603, 'No organization is available to this connection for bootstrap authTools.');
    }
    resolvedOrgId = await resolveDefaultOrgId(auth.partnerId, auth.accessibleOrgIds);
    if (!resolvedOrgId) {
      return jsonRpcError(
        id,
        -32603,
        'Partner has no organizations — create one before calling bootstrap authTools.',
      );
    }
  }

  // Look up partner billing email (used as the admin email in invite templates).
  //
  // Read under a SYSTEM context (#2822). Both non-partner-scoped principals that
  // reach this dispatcher deliberately carry accessiblePartnerIds = []: an
  // org-scoped OAuth bearer (bearerTokenAuth.ts, MCP-OAUTH-06) and any X-API-Key
  // whose source is not `mcp_provisioning` (apiKeyAuth.ts). Both still resolve a
  // non-null auth.partnerId, so the ambient-context read returned zero rows —
  // and RLS does not raise, so the try/catch never fired and partnerAdminEmail
  // silently became ''. Downstream that produced an email notification channel
  // with an empty target (modules/mcpInvites/tools/configureDefaults.ts) and
  // deployment invites rendered with a blank admin contact, both reporting
  // success. The narrow escalation of this one pinned single-column lookup is
  // deliberate: it does NOT widen accessiblePartnerIds, which those middlewares
  // withhold on purpose.
  //
  // Deliberately NOT wrapped in a try/catch. The catch that used to be here
  // never actually fired — RLS returns zero rows without raising, so the ''
  // came from `row?.billingEmail ?? ''`, not from an exception. Now that the
  // read is correct, the only way it can throw is a genuine DB fault, and
  // swallowing that would degrade to the exact same '' the rest of this fix
  // exists to eliminate. A DB fault is not a business outcome; let it surface
  // through the JSON-RPC error path.
  const partnerId = auth.partnerId;
  const [row] = await readWithPartnerAxisVisibility(() =>
    db
      .select({ billingEmail: partners.billingEmail })
      .from(partners)
      .where(eq(partners.id, partnerId))
      .limit(1)
  );
  const partnerAdminEmail = row?.billingEmail ?? '';

  const bootstrapCtx = {
    ip: requestIp(c),
    userAgent: c?.req.header('user-agent') ?? null,
    region: breezeRegion(),
    apiKey: {
      id: apiKey.id,
      partnerId: auth.partnerId,
      defaultOrgId: resolvedOrgId,
      partnerAdminEmail,
      userId: auth.user.id,
    },
  };

  // Shared Tier 3 lifecycle (MCP-OAUTH-12): ledger (fail closed) → handler →
  // complete + uniform `mcp.tool.<name>` audit. The handler's own business
  // audits + dedup (per-invite events, configure_defaults audit, 24h dedupe)
  // remain intact; this wraps them with the fail-closed ledger + uniform audit.
  // The bootstrap handlers take `bootstrapCtx`, not an AuthContext, and never
  // reach the device command queue, so they need no AI origin (#5022 W01).
  const execute = async (): Promise<Tier3ExecutionOutcome> => {
    try {
      const result = await tool.handler(parsed.data, bootstrapCtx);
      const status = classifyBootstrapToolResult(result);
      const resultText = JSON.stringify(result);
      return {
        status,
        ledgerResult: resultText,
        error: status === 'failure' ? bootstrapPartialFailureError(result) : undefined,
        response: jsonRpcResult(id, { content: [{ type: 'text', text: resultText }] }),
      };
    } catch (err) {
      if (err instanceof BootstrapError) {
        return {
          status: 'failure',
          error: err,
          response: jsonRpcError(id, -32000, err.message, {
            code: err.code,
            remediation: err.remediation,
          }),
        };
      }
      const message = sanitizeThrownToolError(tool.definition.name, err);
      return {
        status: 'failure',
        error: err,
        response: jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
          isError: true,
        }),
      };
    }
  };

  return runMcpTier3Lifecycle(
    {
      audit: requestAuditSink(c),
      auth,
      principal: apiKey,
      correlation,
      orgId: resolvedOrgId,
      toolName: tool.definition.name,
      tier: BOOTSTRAP_TOOL_TIER,
      toolInput,
    },
    execute,
    tier3LifecycleResponses(id),
  );
}

// ============================================
// resources/list
// ============================================

function handleResourcesList(id: string | number, domainGrant: McpDomainGrant): JsonRpcResponse {
  return jsonRpcResult(id, {
    // B-W02 (#6156): filtered by resource domain; resources/read applies the
    // same predicate (listed ⇒ readable).
    resources: MCP_RESOURCE_LIST.filter((r) => isDomainGranted(domainGrant, mcpResourceDomain(r.uri))),
  });
}

/**
 * B-W03 (#6157, D-B17): additive in both eras. Each template carries its
 * domain so the list is filtered with the same predicate `resources/read`
 * applies (listed ⇒ readable); the domain is never sent to the client.
 */
const MCP_RESOURCE_TEMPLATE_LIST: ReadonlyArray<{ uriTemplate: string; name: string; mimeType: string; domain: AiToolDomain }> = [
  { uriTemplate: 'breeze://devices/{id}', name: 'Device Detail', mimeType: 'application/json', domain: 'devices' },
];

function handleResourceTemplatesList(id: string | number, domainGrant: McpDomainGrant): JsonRpcResponse {
  return jsonRpcResult(id, {
    resourceTemplates: MCP_RESOURCE_TEMPLATE_LIST
      .filter((t) => isDomainGranted(domainGrant, t.domain))
      .map(({ domain: _domain, ...template }) => template),
  });
}

const MCP_RESOURCE_LIST = [
  {
    uri: 'breeze://devices',
    name: 'Device Inventory',
    description: 'List of all managed devices',
    mimeType: 'application/json'
  },
  {
    uri: 'breeze://alerts',
    name: 'Active Alerts',
    description: 'Currently active alerts across all devices',
    mimeType: 'application/json'
  },
  {
    uri: 'breeze://scripts',
    name: 'Script Library',
    description: 'Available scripts for execution',
    mimeType: 'application/json'
  },
  {
    uri: 'breeze://automations',
    name: 'Automation Rules',
    description: 'Configured automation rules',
    mimeType: 'application/json'
  }
];

// ============================================
// prompts/list, prompts/get
// ============================================

export function handlePromptsList(id: string | number): JsonRpcResponse {
  return jsonRpcResult(id, { prompts: listMcpPrompts() });
}

export function handlePromptsGet(id: string | number, params: Record<string, unknown>): JsonRpcResponse {
  const name = params.name as string | undefined;
  if (!name) return jsonRpcError(id, -32602, 'Missing required parameter: name');
  if (!hasMcpPrompt(name)) return jsonRpcError(id, -32602, `Unknown prompt: ${name}`);
  const args = (params.arguments as Record<string, string>) ?? {};
  try {
    return jsonRpcResult(id, getMcpPrompt(name, args));
  } catch {
    // The prompt exists but rendering blew up — that's an internal fault, not a bad request.
    return jsonRpcError(id, -32603, `Failed to render prompt: ${name}`);
  }
}

// ============================================
// resources/read
// ============================================

/**
 * MCP-OAUTH-03: fail-closed resource RBAC. `resources/read` previously
 * enforced MCP auth + general scope + tenant RLS filtering, but never mapped
 * the requested resource URI to a product permission the way `tools/call`
 * does via checkToolPermission — so a role missing e.g. `devices.read` could
 * still read device/alert/script/automation data through resources/read.
 * This ordered pattern list is the fail-closed authorization boundary:
 * handleResourcesRead consults it BEFORE any site resolution or DB query.
 * Unknown URI families (no pattern match) are denied.
 */
const MCP_RESOURCE_PERMISSIONS: Array<{ pattern: RegExp; permission: { resource: string; action: 'read' } }> = [
  { pattern: /^breeze:\/\/devices$/, permission: { resource: 'devices', action: 'read' } },
  { pattern: /^breeze:\/\/devices\/[0-9a-f-]+$/, permission: { resource: 'devices', action: 'read' } },
  { pattern: /^breeze:\/\/alerts$/, permission: { resource: 'alerts', action: 'read' } },
  { pattern: /^breeze:\/\/scripts$/, permission: { resource: 'scripts', action: 'read' } },
  { pattern: /^breeze:\/\/automations$/, permission: { resource: 'automations', action: 'read' } },
];

function findMcpResourcePermission(uri: string): { resource: string; action: 'read' } | null {
  return MCP_RESOURCE_PERMISSIONS.find((entry) => entry.pattern.test(uri))?.permission ?? null;
}

/**
 * SR-008: explicit ALLOW-LIST of `devices` columns safe to serialize into the
 * `breeze://devices/{id}` MCP resource. An allow-list (not a deny-list) is
 * deliberate — any column added to the schema in future is excluded by
 * default, so a newly-introduced credential/secret column cannot silently
 * leak to an AI/MCP client. Excludes: agent/watchdog/helper token hashes and
 * their issued/expiry timestamps, mTLS certificate material/metadata, and the
 * internal agentId.
 */
export const SAFE_DEVICE_RESOURCE_FIELDS = [
  'id', 'orgId', 'siteId', 'hostname', 'displayName',
  'osType', 'deviceRole', 'deviceRoleSource', 'osVersion', 'osBuild',
  'architecture', 'agentVersion', 'status', 'lastSeenAt', 'enrolledAt',
  'enrolledBy', 'tags', 'customFields', 'managementPosture', 'tccPermissions',
  'desktopAccess', 'lastUser', 'uptimeSeconds', 'isHeadless', 'watchdogStatus',
  'watchdogLastSeen', 'watchdogVersion', 'helperVersion', 'quarantinedAt', 'quarantinedReason',
  'createdAt', 'updatedAt',
] as const;

export function buildSafeDeviceProjection() {
  const cols = getTableColumns(devices);
  return Object.fromEntries(
    SAFE_DEVICE_RESOURCE_FIELDS.map((field) => [field, cols[field]])
  ) as Pick<typeof cols, (typeof SAFE_DEVICE_RESOURCE_FIELDS)[number]>;
}

/**
 * Query a table with org-scoping and return a JSON-RPC resource result.
 */
async function readOrgScopedResource(
  id: string | number,
  uri: string,
  table: any,
  columns: Record<string, any>,
  orgCondition: ReturnType<AuthContext['orgCondition']>,
  options?: {
    extraConditions?: SQL[];
    limit?: number;
    orderBy?: any;
    /**
     * Apply the tool-result field rules (secret-named keys, header maps) to the
     * rows. Needed for any resource that returns an open JSON column.
     */
    redactFields?: boolean;
  }
): Promise<JsonRpcResponse> {
  const conditions: SQL[] = [...(options?.extraConditions || [])];
  if (orgCondition) conditions.push(orgCondition);
  let query = db.select(columns).from(table);
  const result = await (
    conditions.length > 0
      ? query.where(and(...conditions))
      : query
  )
    .limit(options?.limit ?? 50);

  // Round-trip through JSON first so Date values are strings, as they are for
  // tool results, before the field walk sees them.
  const rows = options?.redactFields
    ? redactToolOutputFields(JSON.parse(JSON.stringify(result)), redactAiToolOutputText)
    : result;
  return jsonRpcResult(id, {
    contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(rows, null, 2) }]
  });
}

/**
 * Dual-axis read condition for a dual-ownership table (org XOR partner —
 * scripts, automations #2133). The app-layer filter must MIRROR RLS, never be
 * looser (leak) nor stricter (hide readable rows).
 *
 * Who may see partner-wide rows (org_id NULL) owned by their OWN partner:
 *  - PARTNER-scope callers always: they carry a partner-axis allowlist and pass
 *    RLS `breeze_has_partner_access(partner_id)`.
 *  - ORG-scope callers: since MCP-OAUTH-06 they carry NO partner-axis allowlist
 *    (accessiblePartnerIds: []), so `breeze_has_partner_access` FAILS for them.
 *    Their only partner-wide visibility comes from the RLS catalog read branch
 *    `org_id IS NULL AND partner_id = breeze_current_partner_id()`, which exists
 *    on scripts/alert_templates/script_categories/script_tags (2026-06-13
 *    migration) but NOT on automations. Hence the asymmetry:
 *      • SCRIPTS (orgScopeCatalogRead: true) — org callers DO see partner-wide
 *        rows; omitting the branch here would wrongly hide rows RLS permits
 *        (mirrors REST routes/scripts.ts which OR-s the partner branch for org
 *        scope).
 *      • AUTOMATIONS (orgScopeCatalogRead: false) — automations has no catalog
 *        read branch, so partner-wide rows are invisible to org callers at the
 *        RLS layer; the app layer matches by withholding the branch (mirrors
 *        REST routes/automations.ts which gates it to `scope === 'partner'`).
 */
export function dualAxisResourceCondition(
  auth: AuthContext,
  orgCondition: SQL | undefined,
  table: { orgId: PgColumn; partnerId: PgColumn },
  options: { orgScopeCatalogRead: boolean },
): SQL | undefined {
  if (!orgCondition) return undefined; // system scope — no tenant filter
  if (!auth.partnerId) return orgCondition;

  const partnerWideVisible =
    auth.scope === 'partner' || options.orgScopeCatalogRead;
  if (!partnerWideVisible) return orgCondition;

  return or(
    orgCondition,
    and(isNull(table.orgId), eq(table.partnerId, auth.partnerId)),
  ) as SQL;
}

async function handleResourcesRead(
  id: string | number,
  params: Record<string, unknown>,
  auth: AuthContext,
  domainGrant: McpDomainGrant,
  apps: {
    clientExtensions: McpClientExtensions;
    scopes: string[];
    apiKey: McpApiKeyContext | undefined;
    auditExtras: McpAuditExtras;
  },
): Promise<JsonRpcResponse> {
  const uri = params.uri as string;
  if (!uri) {
    return jsonRpcError(id, -32602, 'Missing required parameter: uri');
  }
  // One copy of the unknown-URI body: the B-W05 app branch must answer it
  // byte-for-byte, or a caller failing the app gate could tell the app exists.
  const unknownResourceUri = () => jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`);

  // B-W05 (#6159, D-B43): a registered MCP App URI (exact match) is decided
  // here, before MCP_RESOURCE_PERMISSIONS (which has no row for it), by the
  // same gate as its tools/list `_meta.ui`. Every gate failure — flag,
  // declaration, scope, domain, RBAC — is the unknown-URI body: a caller who
  // fails it was never shown the URI. The view carries no tenant data; no DB.
  const app = findMcpAppByUri(uri);
  if (app) {
    const available = await isMcpAppAvailableForCaller(app, auth, apps.clientExtensions, () => {
      const tool = getToolDefinitions().find((definition) => definition.name === app.toolName);
      return tool !== undefined && isToolListedForCaller(tool, buildMcpListingContext(apps.scopes, auth, apps.apiKey));
    });
    if (!available) return unknownResourceUri();
    apps.auditExtras.mcpApp = app.key;
    return jsonRpcResult(id, mcpAppResourceContents(app));
  }

  // MCP-OAUTH-03: authorize the URI before any site resolution or DB query.
  // OAuth consent and tenant RLS only prove membership, not that the
  // caller's role includes the resource's read permission — that's this
  // check's job, and it must fail closed (unknown URI families denied).
  const requiredPermission = findMcpResourcePermission(uri);
  if (!requiredPermission) {
    return unknownResourceUri();
  }
  // B-W02 (#6156): domain gate after the (pure) unknown-URI check — so an
  // unknown URI answers identically for every principal — and before RBAC
  // and any DB read.
  const resourceDomain = mcpResourceDomain(uri);
  if (!isDomainGranted(domainGrant, resourceDomain)) {
    const denial = buildDomainNotGrantedError(uri, resourceDomain);
    return jsonRpcError(id, denial.code, denial.message, denial.data);
  }
  try {
    const permError = await checkPermissionRequirement(auth, requiredPermission);
    if (permError) {
      return jsonRpcError(id, -32603, permError);
    }
  } catch (err) {
    console.error('[MCP] Permission check failed for resource:', uri, err);
    return jsonRpcError(id, -32000, 'Unable to verify permissions');
  }

  const orgCond = auth.orgCondition;

  // Site axis (app-layer only; RLS does NOT enforce it). A site-restricted
  // caller (auth.allowedSiteIds + canAccessSite) may only see devices/alerts
  // for devices in their allowed sites. tools/call enforces this via
  // verifyDeviceAccess, but resources/read previously applied only the org
  // condition. We resolve the allowed device-id set once (per the caller's
  // org) and narrow the device + alert list resources to it. No-op for
  // unrestricted callers (resolveSiteAllowedDeviceIds returns null).
  const siteOrgId = auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
  const siteAllowedDeviceIds =
    auth.canAccessSite && siteOrgId
      ? await resolveSiteAllowedDeviceIds(siteOrgId, auth)
      : null;

  try {
    if (uri === 'breeze://devices') {
      // Ephemeral Quick Support devices live in the partner's hidden
      // 'quick_support' org, which deliberately stays inside accessibleOrgIds —
      // orgCond() will not filter them, so exclude them explicitly.
      const deviceSiteConditions: SQL[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];
      deviceSiteConditions.push(
        ...(siteAllowedDeviceIds === null
          ? []
          : siteAllowedDeviceIds.length === 0
            ? // Restricted caller with zero in-scope devices — match no rows.
              [inArray(devices.id, ['00000000-0000-0000-0000-000000000000'])]
            : [inArray(devices.id, siteAllowedDeviceIds)])
      );
      return await readOrgScopedResource(id, uri, devices, {
        id: devices.id,
        hostname: devices.hostname,
        status: devices.status,
        osType: devices.osType,
        osVersion: devices.osVersion,
        agentVersion: devices.agentVersion,
        lastSeenAt: devices.lastSeenAt
      }, orgCond(devices.orgId), { extraConditions: deviceSiteConditions, limit: 500 });
    }

    if (uri === 'breeze://alerts') {
      const alertSiteConditions: SQL[] = [
        eq(alerts.status, 'active' as typeof alerts.status.enumValues[number]),
      ];
      if (siteAllowedDeviceIds !== null) {
        // Narrow alerts to those raised on devices the caller may see; a
        // site-owned topology alert follows its OWNING topology site (M3-D6),
        // never its origin device's. Empty allowlists match no rows.
        alertSiteConditions.push(alertSiteScopeByDeviceIds({
          allowedSiteIds: auth.allowedSiteIds,
          allowedDeviceIds: siteAllowedDeviceIds,
          deviceAxis: auth.allowedDeviceIds !== undefined,
        })!);
      }
      return await readOrgScopedResource(id, uri, alerts, {
        id: alerts.id,
        title: alerts.title,
        severity: alerts.severity,
        status: alerts.status,
        deviceId: alerts.deviceId,
        triggeredAt: alerts.triggeredAt
      }, orgCond(alerts.orgId), {
        extraConditions: alertSiteConditions,
        limit: 200
      });
    }

    if (uri === 'breeze://scripts') {
      // Scripts are dual-owned — include the caller's partner-wide scripts.
      return await readOrgScopedResource(id, uri, scripts, {
        id: scripts.id,
        name: scripts.name,
        description: scripts.description,
        language: scripts.language,
        category: scripts.category
      }, dualAxisResourceCondition(auth, orgCond(scripts.orgId), scripts, {
        // scripts have the RLS catalog read branch — org-scope callers see
        // their own partner-wide scripts.
        orgScopeCatalogRead: true,
      }), {
        extraConditions: [isNull(scripts.deletedAt)],
        limit: 200
      });
    }

    if (uri === 'breeze://automations') {
      // Automations are dual-owned (#2133) — include partner-wide rows.
      return await readOrgScopedResource(id, uri, automations, {
        id: automations.id,
        name: automations.name,
        description: automations.description,
        enabled: automations.enabled,
        trigger: automations.trigger,
        // W06 (#5221, Decision 9): additive `conversion: { id, state, flowId } | null`.
        conversion: conversionSummarySql(automations.id),
      }, dualAxisResourceCondition(auth, orgCond(automations.orgId), automations, {
        // automations have NO catalog read branch — org-scope callers do NOT
        // see partner-wide automations (aligns with routes/automations.ts).
        orgScopeCatalogRead: false,
      }), { limit: 200, redactFields: true });
    }

    // Handle dynamic resource URIs: breeze://devices/{id}
    const deviceMatch = uri.match(/^breeze:\/\/devices\/([0-9a-f-]+)$/);
    if (deviceMatch?.[1]) {
      const deviceId = deviceMatch[1];
      const orgFilter = orgCond(devices.orgId);
      const conditions: SQL[] = [eq(devices.id, deviceId)];
      if (orgFilter) conditions.push(orgFilter);

      const [device] = await db
        .select(buildSafeDeviceProjection())
        .from(devices)
        .where(and(...conditions))
        .limit(1);

      // Site axis (app-layer only): a site-restricted caller must not resolve a
      // device outside their allowed sites — treat as not-found. siteId is in
      // SAFE_DEVICE_RESOURCE_FIELDS so the projection already carries it.
      // `device.id` is load-bearing: an exact-device caller (`allowedDeviceIds`,
      // a resource-scoped agent run) is denied by a site alone, so omitting it
      // would deny the caller its OWN device.
      if (!device || deviceSiteDenied(auth, device.siteId, device.id)) {
        return jsonRpcError(id, -32602, `Device not found: ${deviceId}`);
      }

      return jsonRpcResult(id, {
        contents: [{
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(device, null, 2)
        }]
      });
    }

    return jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`);
  } catch (err) {
    const message = sanitizeThrownToolError('mcp_resources_read', err, { uri });
    return jsonRpcError(id, -32603, message);
  }
}

// ============================================
// Helpers
// ============================================

function jsonRpcResult(id: string | number, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, data } };
}

/**
 * Resolve the partner's default (first-created) organization id. Mirrors the
 * convention used by configure_defaults / send_deployment_invites. Used to
 * scope partner.* audit events so query_audit_log surfaces them for the
 * partner's own MCP caller, and to default the bootstrap-authTool dispatch
 * orgId for partner-scoped OAuth tokens (which intentionally have org_id=null
 * since partner-admins span all orgs).
 *
 * `allowedOrgIds` is the caller's own organization list (the AuthContext's
 * `accessibleOrgIds`, which leaves out every organization that blocks the
 * caller's OAuth client). When given, the default is the oldest organization
 * in that list, and an empty list resolves to null without a read. Omit it
 * only where no caller context exists.
 *
 * Inlined here after activationRoutes.ts was deleted in Phase 4 — the only
 * remaining caller is this file.
 */
export async function resolveDefaultOrgId(
  partnerId: string,
  allowedOrgIds?: readonly string[] | null,
): Promise<string | null> {
  if (allowedOrgIds && allowedOrgIds.length === 0) return null;
  try {
    const [row] = await db
      .select({ id: organizations.id })
      .from(organizations)
      // The hidden Quick Support and holding orgs can be the partner's oldest
      // org — neither may become the default org for audit scoping or authTool
      // dispatch.
      .where(and(
        eq(organizations.partnerId, partnerId),
        notHiddenOrgType(),
        ...(allowedOrgIds ? [inArray(organizations.id, [...allowedOrgIds])] : []),
      ))
      .orderBy(asc(organizations.createdAt))
      .limit(1);
    return row?.id ?? null;
  } catch (err) {
    console.error('[mcpServer] failed to resolve default orgId for partner', partnerId, err);
    return null;
  }
}
