/**
 * Microsoft 365 AI tool handlers.
 *
 * This file has two distinct halves:
 *
 * 1. Helpdesk tools (m365_lookup_user, m365_recent_signins,
 *    m365_list_group_memberships, m365_disable_user, m365_reset_password) —
 *    each exported handler is a clean, unit-testable function with an
 *    EXPLICIT sessionId parameter: (input, auth, sessionId) => Promise<string>.
 *    They are registered inline inside createBreezeMcpServer (see
 *    aiAgentSdkTools.ts), which supplies the session id from the active AI
 *    session. Flow per call: resolve session + customer connection (with
 *    cross-org guard) -> optionally resolve a UPN to an object id -> invoke
 *    the Delegant tool -> format a concise LLM-readable string.
 *
 * 2. Typed Graph read-query tools (m365_query_users, m365_query_signins,
 *    m365_query_intune_devices, m365_query_groups, m365_query_org,
 *    m365_query_sites) — standard registry `AiTool`s with the ordinary
 *    `(input, auth) => Promise<string>` handler signature, registered into
 *    the shared `aiTools` map via `registerM365Tools`. These map their input
 *    onto a typed `M365ReadAction` and delegate to
 *    `executeM365ReadAction` (the Task 8 control-plane service), which owns
 *    the authz ladder, budget, and audit trail. See "Typed Graph read-query
 *    tools" below.
 */

import type { AuthContext } from '../middleware/auth';
import { invokeDelegantTool, type DelegantToolName, type DelegantInvokeResult } from './delegantClient';
import { invokeDirect, hasDirectM365Connection } from './m365DirectGraph';
import { cippAliasReadForDirectTool } from './cippGraphAlias';
import type { DelegantM365ConnectionRow } from '../db/schema/delegant';
import {
  loadSession, loadConnection, authorizeConnection, formatResultForLlm, errorString,
} from './m365Helpers';
import {
  DELEGANT_BASE_URL, DELEGANT_SERVICE_TOKEN, DELEGANT_PRINCIPAL_SIGNING_KEY, DELEGANT_PRINCIPAL_KID,
} from '../config/env';
import {
  m365ReadActionSchema, m365WriteActionSchema, type M365ReadAction, type M365MutatingAction, type M365WriteActionId,
} from '@breeze/shared/m365';
import { executeM365WriteActionForAuth } from './m365ControlPlane/writeActionService';
import { buildWriteAction } from './m365ToolsHeadless';
import { executeM365ReadAction, type M365ReadActionServiceResult } from './m365ControlPlane/readActionService';
import type { AiTool } from './aiTools';
import type { SecretToolResult } from './actionIntents/secretBearingTools';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { sanitizeUntrustedToolText, sanitizeUntrustedToolValue } from './aiInputSanitizer';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import type { ActionIntent } from '../db/schema/actionIntents';
import { m365Connections } from '../db/schema/m365';
import { delegantM365Connections } from '../db/schema/delegant';
import { executeM365WriteActionByOrg } from './m365ControlPlane/writeActionService';
import { executeM365UserLookupForCallerTarget } from './m365ControlPlane/readActionService';
import {
  callerAction, loadCallerIntent, loadPinnedCallerBackend, normalizeTenantId, requireResolvedOid, type CallerBackend,
} from './actionIntents/callerTarget';
import { prepareCallerDispatch } from './callerVerification/dispatch';
import { requireCallerVerification } from './callerVerification/gate';
import { CallerVerificationRequiredError, CallerVerificationValidationError } from './callerVerification/errors';
import type { CallerVerificationAction } from './callerVerification/types';
import type { ToolExecutionContext } from './toolExecutionContext';

const env = {
  DELEGANT_BASE_URL, DELEGANT_SERVICE_TOKEN, DELEGANT_PRINCIPAL_SIGNING_KEY, DELEGANT_PRINCIPAL_KID,
};

export const m365ToolTiers: Record<string, 1 | 3> = {
  m365_lookup_user: 1,
  m365_recent_signins: 1,
  m365_list_group_memberships: 1,
  m365_disable_user: 3,
  m365_reset_password: 3,
  // Control-plane identity writes (Operator Recipe Library M1, spec §7.1).
  // Session-only like the pair above (never in the shared aiTools map), but
  // dispatched through the control plane, not Delegant.
  m365_revoke_sessions: 3,
  m365_remove_license: 3,
  m365_assign_license: 3,
  m365_remove_from_group: 3,
  m365_add_to_group: 3,
  m365_retire_intune_device: 3,
  m365_create_user: 3,
  m365_set_auto_reply: 3,
};

/** One-line tool-search hints for session-aware M365 tools. Keys mirror m365ToolTiers. */
export const m365ToolSearchHints: Readonly<Record<string, string>> = {
  m365_lookup_user: 'Find a Microsoft 365 user by email, account enabled state, licenses and MFA status',
  m365_recent_signins: 'Recent Entra sign-in events, failed logins and conditional access outcomes for a user',
  m365_list_group_memberships: 'Microsoft 365 group memberships for a user, security groups and distribution lists',
  m365_disable_user: 'Disable a Microsoft 365 user account and block sign-in',
  m365_reset_password: 'Reset a Microsoft 365 user password and require a password change at next sign-in',
  m365_revoke_sessions: 'Revoke all Microsoft 365 sign-in sessions and refresh tokens for a user',
  m365_remove_license: 'Remove Microsoft 365 licenses (SKUs) from a user',
  m365_assign_license: 'Assign Microsoft 365 licenses (SKUs) to a user, failing closed when no seat is free',
  m365_remove_from_group: 'Remove a user from a Microsoft 365 or Entra group',
  m365_add_to_group: 'Add a user to a Microsoft 365 or Entra group',
  m365_retire_intune_device: 'Retire an Intune managed device (removes company data and unenrols it; not a full wipe)',
  m365_create_user: 'Create a Microsoft 365 user with a temporary password the user must change at first sign-in',
  m365_set_auto_reply: 'Set, schedule or disable a Microsoft 365 mailbox automatic reply (out of office)',
};

// v1 single-customer seeding: every action is attributed to one static acting
// principal + one agent principal sourced from env. This is a deliberate v1
// shortcut (per-technician principal mapping is a known follow-up) — see the
// operator runbook. Named DELEGANT_* (not DELEGANT_TEST_*) because these are
// real production config, not test scaffolding.
function principals(auth: AuthContext) {
  return {
    actingUser: {
      breezeUserId: auth.user.id,
      delegantPrincipalId: process.env.DELEGANT_ACTING_USER_ID ?? '',
    },
    agent: { delegantPrincipalId: process.env.DELEGANT_AGENT_ID ?? '' },
  };
}

// The handler layer is backend-agnostic: a session resolves to EITHER a direct
// Graph backend (self-hosted, the org has its own m365_connections row) or the
// Delegant broker connection (session.delegantM365ConnectionId). `call()`
// dispatches on this; every handler stays identical.
//
// Caller verification W05 (#6354): the two protected mutations
// (disable_user / reset_user_password) never use resolveContext — they
// dispatch through the connection PINNED on their action intent
// (loadM365MutationContext), which may also be the control-plane Graph
// actions executor (`controlPlane`).
type Backend =
  | { backend: 'direct'; orgId: string; connectionId?: string }
  | { backend: 'controlPlane'; orgId: string; connectionId: string }
  | { backend: 'delegant'; conn: DelegantM365ConnectionRow };
type ResolvedContext = { error: string } | Backend;

async function resolveContext(auth: AuthContext, sessionId: string): Promise<ResolvedContext> {
  const session = await loadSession(sessionId);
  if (!session) return { error: errorString('session_not_found', 'AI session not found.') };
  // Prefer the direct Graph backend when this org has its own M365 connection
  // (no Delegant broker required). Falls back to the Delegant session connection.
  if (auth.orgId && (await hasDirectM365Connection(auth.orgId))) {
    return { backend: 'direct', orgId: auth.orgId };
  }
  if (!session.delegantM365ConnectionId) {
    return {
      error: errorString(
        'no_customer_selected',
        'No M365 connection for this organization, and no Delegant customer is selected for this session. Connect Microsoft 365 in settings.',
      ),
    };
  }
  const conn = await loadConnection(session.delegantM365ConnectionId);
  const authz = authorizeConnection(conn, auth.orgId ?? '');
  if (!authz.ok) {
    return { error: errorString('connection_not_found', 'M365 connection not found for this session.') };
  }
  return { backend: 'delegant', conn: authz.conn };
}

async function call(
  ctx: Backend,
  auth: AuthContext,
  sessionId: string,
  toolName: DelegantToolName,
  parameters: Record<string, unknown>,
  context?: ToolExecutionContext,
): Promise<DelegantInvokeResult> {
  if (ctx.backend === 'direct') {
    // CIPP Graph override: when the org's partner has the toggle on, serve the
    // aliasable reads (get_user, list_groups) from the CIPP backend instead of
    // legacy Graph. Everything else falls through to invokeDirect unchanged.
    const aliased = await cippAliasReadForDirectTool(ctx.orgId, toolName, parameters);
    if (aliased) return aliased;
    // DirectInvokeResult is structurally a subset of DelegantInvokeResult; its
    // error `code` is a plain string (formatResultForLlm reads it for display
    // only), so the cast is sound. invokeDirect itself runs the caller
    // verification dispatch guard for disable_user / reset_user_password.
    return (await invokeDirect(ctx.orgId, toolName, parameters, {
      actionIntentId: context?.actionIntentId,
    })) as DelegantInvokeResult;
  }
  if (ctx.backend === 'controlPlane') {
    // Only the two protected mutations are ever routed here (by the pinned
    // intent); the write service runs the dispatch guard before the executor.
    if (toolName !== 'disable_user' && toolName !== 'reset_user_password') {
      return { kind: 'error', code: 'bad_request', message: `Unsupported tool: ${toolName}` } as DelegantInvokeResult;
    }
    const outcome = await executeM365WriteActionByOrg(ctx.orgId, {
      type: toolName === 'disable_user' ? 'm365.user.disable' : 'm365.user.reset_password',
      oid: String(parameters.userId ?? ''),
      reason: String(parameters.reason ?? ''),
    }, {
      actionIntentId: context?.actionIntentId,
      idempotencyKey: context?.actionIntentId,
      actorId: auth.user.id,
    });
    if (!outcome.ok && outcome.code === 'executor_unavailable') {
      // Can only happen after the dispatch marker committed: the change may
      // have been applied. Say so instead of inviting a blind retry.
      return {
        kind: 'error', code: outcome.code,
        message: 'The Microsoft 365 executor became unavailable after the change was sent; it may have been applied. Confirm in Entra before retrying.',
      } as unknown as DelegantInvokeResult;
    }
    return (outcome.ok
      ? { kind: 'ok', data: outcome.result }
      : { kind: 'error', code: outcome.code, message: outcome.message }) as DelegantInvokeResult;
  }
  if (toolName === 'disable_user' || toolName === 'reset_user_password') {
    // Caller verification: pinned intent, consumed grant, both fences and the
    // committed dispatch marker — with THIS broker connection and tenant —
    // immediately before the broker mutation. A refusal throws.
    await prepareCallerDispatch({
      orgId: ctx.conn.orgId, intentId: context?.actionIntentId,
      action: toolName === 'disable_user' ? 'disable_user' : 'reset_password',
      connectionId: ctx.conn.id, backendTenantId: ctx.conn.m365TenantId,
      oid: String(parameters.userId ?? ''),
    }, requireCallerVerification);
  }
  const p = principals(auth);
  return invokeDelegantTool(
    { connection: ctx.conn, toolName, parameters, actingUser: p.actingUser, agent: p.agent, sessionId },
    { env },
  );
}

/**
 * Resolve a user identifier to a Graph object id. UPNs (containing '@') are
 * resolved via a get_user call first; bare object ids are returned as-is.
 * On failure returns the underlying error (code + message) so the caller can
 * distinguish a genuinely-absent user (404 'not_found') from an auth/permission/
 * transport failure that must not masquerade as "user not found".
 */
type ResolveUserResult =
  | { ok: true; userId: string }
  | { ok: false; error: { code: string; message: string } };

async function resolveUserId(
  identifier: string,
  ctx: Backend,
  auth: AuthContext,
  sessionId: string,
): Promise<ResolveUserResult> {
  if (!identifier.includes('@')) return { ok: true, userId: identifier };
  const res = await call(ctx, auth, sessionId, 'get_user', { userId: identifier });
  if (res.kind === 'ok') return { ok: true, userId: (res.data as { id?: string } | null)?.id ?? identifier };
  // Propagate the real failure instead of collapsing every non-ok result to
  // "user not found": only a 404 (code 'not_found') means the user is genuinely
  // absent. auth_failed / forbidden / 5xx are config/permission/transport
  // errors that must surface as themselves, not as a phantom missing user.
  return { ok: false, error: { code: res.code, message: res.message } };
}

/**
 * Caller verification W05 (#6354): the backend and pinned object id a released
 * protected intent dispatches to. Reads the intent by id under the ambient db
 * context (the session handler / release worker opens the requester's org
 * scope). Never re-selects a backend and never resolves a UPN: the mutation
 * goes to `intent.target_entra_oid` through `intent.target_connection_ref`.
 * Throws the typed refusal when there is no intent or it is not pinned, and
 * `CallerVerificationValidationError('connection_not_ready')` when the pinned
 * connection is gone/inactive or now points at another tenant.
 */
export async function loadM365MutationContext(
  orgId: string,
  action: CallerVerificationAction,
  intentId?: string,
): Promise<{ intent: ActionIntent; ctx: Backend; userId: string }> {
  const refuse = (reason: 'no_fresh_verification' | 'subject_unmatched' | 'target_rebound'): never => {
    throw new CallerVerificationRequiredError({ orgId, contactId: null, action, requiredTier: 2, reason, latest: null });
  };
  if (!intentId) return refuse('no_fresh_verification');
  const intent = await loadCallerIntent(orgId, intentId);
  if (!intent) return refuse('no_fresh_verification');
  if (callerAction(intent.actionName) !== action) return refuse('target_rebound');
  if (!intent.targetConnectionRef || !intent.targetEntraOid || !intent.targetEntraTenantId) return refuse('subject_unmatched');
  const selected = await loadPinnedCallerBackend(orgId, intent.targetConnectionRef);
  if (selected.tenantId !== intent.targetEntraTenantId.toLowerCase()) {
    throw new CallerVerificationValidationError('connection_not_ready', 'The pinned Microsoft connection changed tenant');
  }
  if (selected.backend === 'delegant') {
    const conn = await loadConnection(selected.connectionId);
    const authz = authorizeConnection(conn, orgId);
    if (!authz.ok) throw new CallerVerificationValidationError('connection_not_ready', 'The pinned Microsoft connection is unavailable');
    return { intent, ctx: { backend: 'delegant', conn: authz.conn }, userId: intent.targetEntraOid };
  }
  return {
    intent,
    ctx: selected.backend === 'direct'
      ? { backend: 'direct', orgId, connectionId: selected.connectionId }
      : { backend: 'controlPlane', orgId, connectionId: selected.connectionId },
    userId: intent.targetEntraOid,
  };
}

/**
 * Caller verification W05 (#6354): choose the ONE Microsoft connection a
 * protected identity action will act through and resolve the requested user
 * (UPN or object id) to its canonical tenant + object id through it. Called at
 * intent creation under the requester's org db context.
 *
 * Selection order: the org's active legacy-direct connection; else the
 * selected AI session's authorised Delegant connection; else the active
 * customer-graph-actions (control-plane) connection; else exactly one active
 * Delegant connection (several → ambiguous). The chosen connection id is
 * pinned on the intent; release never falls back to another.
 *
 * Every lookup verifies the credential it actually used belongs to the chosen
 * connection and tenant, and the connection is re-loaded afterwards: a
 * re-point during the lookup refuses `tenant_mismatch`.
 */
export async function resolveM365CallerTarget(
  auth: AuthContext,
  orgId: string,
  identifier: string,
  sessionId?: string,
): Promise<CallerBackend & { entraOid: string }> {
  if (!auth.canAccessOrg(orgId)) throw new Error('Organization not accessible');
  if (!identifier) throw new CallerVerificationValidationError('subject_unmatched', 'A user identifier is required');
  const connections = await db.select({ id: m365Connections.id, profile: m365Connections.profile })
    .from(m365Connections).where(and(eq(m365Connections.orgId, orgId), eq(m365Connections.status, 'active')));
  let selectedId = connections.find((c) => c.profile === 'legacy-direct')?.id;
  if (!selectedId && sessionId) {
    const session = await loadSession(sessionId);
    if (session && session.orgId === orgId && session.userId === auth.user.id && session.delegantM365ConnectionId) {
      const allowed = authorizeConnection(await loadConnection(session.delegantM365ConnectionId), orgId);
      if (allowed.ok) selectedId = allowed.conn.id;
    }
  }
  selectedId ??= connections.find((c) => c.profile === 'customer-graph-actions')?.id;
  if (!selectedId) {
    const brokers = await db.select({ id: delegantM365Connections.id }).from(delegantM365Connections).where(and(
      eq(delegantM365Connections.orgId, orgId), eq(delegantM365Connections.status, 'active'),
    ));
    if (brokers.length > 1) throw new CallerVerificationValidationError('subject_ambiguous', 'Select one Microsoft connection for this session');
    selectedId = brokers[0]?.id;
  }
  if (!selectedId) throw new CallerVerificationValidationError('connection_not_ready', 'No Microsoft 365 connection is available for this organization');

  const selected = await loadPinnedCallerBackend(orgId, selectedId);
  let resource: unknown;
  if (selected.backend === 'controlPlane') {
    const result = await executeM365UserLookupForCallerTarget(orgId, identifier, selected.tenantId, auth.user.id);
    if (!result.ok) {
      if (result.code === 'tenant_mismatch') throw new CallerVerificationValidationError('tenant_mismatch', result.message);
      if (result.code === 'graph_not_found' || result.code === 'invalid_subject') {
        throw new CallerVerificationValidationError('subject_unmatched', result.message);
      }
      if (result.code === 'tools_disabled' || result.code === 'connection_not_ready') {
        throw new CallerVerificationValidationError('connection_not_ready', result.message);
      }
      throw new Error(`Microsoft target lookup failed: ${result.code}`);
    }
    if (result.kind !== 'resource') throw new Error('Microsoft target lookup returned no user');
    resource = result.resource;
  } else if (selected.backend === 'direct') {
    const result = await invokeDirect(orgId, 'get_user', { userId: identifier }, {
      expectedConnection: { connectionId: selected.connectionId, tenantId: selected.tenantId },
    });
    if (result.kind !== 'ok') {
      if (result.code === 'not_found') throw new CallerVerificationValidationError('subject_unmatched', 'Microsoft 365 user not found');
      throw new Error(`Microsoft target lookup failed: ${result.code}`);
    }
    resource = result.data;
  } else {
    const conn = await loadConnection(selected.connectionId);
    if (!conn || conn.id !== selected.connectionId || conn.orgId !== orgId
      || normalizeTenantId(conn.m365TenantId) !== selected.tenantId || conn.status !== 'active') {
      throw new CallerVerificationValidationError('tenant_mismatch', 'Microsoft connection changed during target lookup');
    }
    const p = principals(auth);
    const result = await invokeDelegantTool({
      connection: conn, toolName: 'get_user', parameters: { userId: identifier },
      actingUser: p.actingUser, agent: p.agent, sessionId: sessionId ?? 'caller-target',
    }, { env });
    if (result.kind !== 'ok') {
      if (result.code === 'not_found') throw new CallerVerificationValidationError('subject_unmatched', 'Microsoft 365 user not found');
      throw new Error(`Microsoft target lookup failed: ${result.code}`);
    }
    resource = result.data;
  }
  const after = await loadPinnedCallerBackend(orgId, selected.connectionId);
  if (after.tenantId !== selected.tenantId || after.backend !== selected.backend) {
    throw new CallerVerificationValidationError('tenant_mismatch', 'Microsoft connection changed during target lookup');
  }
  return { ...selected, entraOid: requireResolvedOid(resource) };
}

/** Session handlers: a pinned connection that is gone/inactive is an ordinary tool error. */
function pinnedConnectionError(error: unknown): string | null {
  return error instanceof CallerVerificationValidationError && error.code === 'connection_not_ready'
    ? errorString('connection_not_found', 'The Microsoft 365 connection this action was approved for is no longer available.')
    : null;
}

/**
 * The helpdesk reads return prose ("M365 user profile: {...}"), so the
 * field-name fence in aiToolOutput.ts (RAW_TEXT_FIELDS_BY_TOOL) never parses
 * them. The Graph payload is unprojected and its strings (display names, job
 * titles, group descriptions, a sign-in's device name and browser user agent)
 * are chosen in the customer's tenant, so every string in it is fenced here.
 */
const fencedGraphJson = (data: unknown): string => JSON.stringify(sanitizeUntrustedToolValue(data));

/**
 * A backend error code is kept only when it is a plain identifier; anything
 * else is replaced, never echoed. Today's codes are fixed Breeze/broker sets.
 */
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.]{1,80}$/;
const safeErrorCode = (code: unknown): string =>
  typeof code === 'string' && SAFE_ERROR_CODE.test(code) ? code : 'unexpected';

/**
 * An error result whose message did not come from Breeze. A Graph error
 * message (direct backend) or a broker error message can quote strings chosen
 * in the customer's tenant, so the message is fenced on its own, before any
 * Breeze prefix is added: a role label or tag is only filtered at the start of
 * a line or sentence. These strings also reach the headless release path,
 * which stores the handler's return without compactToolResultForChat.
 */
const fencedErrorString = (code: unknown, message: unknown, prefix = ''): string =>
  errorString(safeErrorCode(code), `${prefix}${sanitizeUntrustedToolText(String(message))}`);

const errorTemplate = (e: { code: string; message: string }): string =>
  fencedErrorString(e.code, e.message, 'Could not complete the M365 operation: ');

const unresolvedUser = (identifier: string): string =>
  errorString('user_not_found', `Could not find an M365 user matching "${identifier}".`);

function requireString(input: Record<string, unknown>, key: string): string | null {
  const v = input[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Site/exact-device ceiling for the MUTATING helpdesk tools.
 *
 * Every m365_* write is gated on `organizations:write` (aiGuardrails.ts), which
 * a site-restricted technician can legitimately hold — so after the permission
 * remap they could disable a user or reset a password through chat. These Graph
 * operations act on the WHOLE customer tenant: there is no per-site slice of a
 * directory account to narrow to, so they fail closed exactly as every other
 * org-wide governance object does (`canMutateOrgWideGovernance`). Reads are
 * unaffected — they are already narrowed by the control plane's authz ladder.
 *
 * Returns the denial string to hand straight back, or `null` to proceed.
 */
function siteCeilingDenied(auth: AuthContext): string | null {
  return canMutateOrgWideGovernance(auth)
    ? null
    : errorString('site_scope_denied', SITE_CEILING_WRITE_DENIED_MESSAGE);
}

export async function m365LookupUserHandler(
  input: Record<string, unknown>,
  auth: AuthContext,
  sessionId: string,
): Promise<string> {
  const ctx = await resolveContext(auth, sessionId);
  if ('error' in ctx) return ctx.error;
  const identifier = requireString(input, 'userIdentifier');
  if (!identifier) return errorString('missing_user', 'A user identifier (UPN or object id) is required.');

  const result = await call(ctx, auth, sessionId, 'get_user', { userId: identifier });
  return formatResultForLlm(result, {
    successTemplate: (data) => `M365 user profile: ${fencedGraphJson(data)}`,
    errorTemplate,
  });
}

export async function m365RecentSigninsHandler(
  input: Record<string, unknown>,
  auth: AuthContext,
  sessionId: string,
): Promise<string> {
  const ctx = await resolveContext(auth, sessionId);
  if ('error' in ctx) return ctx.error;
  const identifier = requireString(input, 'userIdentifier');
  if (!identifier) return errorString('missing_user', 'A user identifier (UPN or object id) is required.');

  const resolved = await resolveUserId(identifier, ctx, auth, sessionId);
  if (!resolved.ok) {
    return resolved.error.code === 'not_found'
      ? unresolvedUser(identifier)
      : errorTemplate(resolved.error);
  }
  const userId = resolved.userId;

  const result = await call(ctx, auth, sessionId, 'get_user_signin_activity', { userId });
  return formatResultForLlm(result, {
    successTemplate: (data) => `Recent sign-in activity for ${identifier}: ${fencedGraphJson(data)}`,
    errorTemplate,
  });
}

export async function m365ListGroupMembershipsHandler(
  _input: Record<string, unknown>,
  auth: AuthContext,
  sessionId: string,
): Promise<string> {
  const ctx = await resolveContext(auth, sessionId);
  if ('error' in ctx) return ctx.error;

  const result = await call(ctx, auth, sessionId, 'list_groups', {});
  return formatResultForLlm(result, {
    successTemplate: (data) => `Groups in the customer tenant: ${fencedGraphJson(data)}`,
    errorTemplate,
  });
}

export async function m365DisableUserHandler(
  input: Record<string, unknown>,
  auth: AuthContext,
  sessionId: string,
  context?: ToolExecutionContext,
): Promise<string> {
  const ceiling = siteCeilingDenied(auth);
  if (ceiling) return ceiling;
  const reason = requireString(input, 'reason');
  if (!reason) return errorString('missing_reason', 'A reason is required for this action.');
  const identifier = requireString(input, 'userIdentifier');
  if (!identifier) return errorString('missing_user', 'A user identifier (UPN or object id) is required.');

  // Caller verification W05: the target is the intent's PINNED object id on
  // its pinned connection — never a fresh resolution of `userIdentifier`
  // (display only), so a UPN rename cannot redirect an approved disable.
  let pinned;
  try {
    pinned = await loadM365MutationContext(auth.orgId ?? '', 'disable_user', context?.actionIntentId);
  } catch (error) {
    const message = pinnedConnectionError(error);
    if (message) return message;
    throw error;
  }

  const result = await call(pinned.ctx, auth, sessionId, 'disable_user', { userId: pinned.userId, reason }, context);
  return formatResultForLlm(result, {
    successTemplate: () => `Disabled (blocked sign-in for) M365 user ${identifier}.`,
    errorTemplate,
  });
}

export async function m365ResetPasswordHandler(
  input: Record<string, unknown>,
  auth: AuthContext,
  sessionId: string,
  context?: ToolExecutionContext,
): Promise<SecretToolResult> {
  const ceiling = siteCeilingDenied(auth);
  if (ceiling) return { kind: 'error', llmText: ceiling };
  const reason = requireString(input, 'reason');
  if (!reason) return { kind: 'error', llmText: errorString('missing_reason', 'A reason is required for this action.') };
  const identifier = requireString(input, 'userIdentifier');
  if (!identifier) return { kind: 'error', llmText: errorString('missing_user', 'A user identifier (UPN or object id) is required.') };

  // Caller verification W05: pinned target only (see m365DisableUserHandler).
  let pinned;
  try {
    pinned = await loadM365MutationContext(auth.orgId ?? '', 'reset_password', context?.actionIntentId);
  } catch (error) {
    const message = pinnedConnectionError(error);
    if (message) return { kind: 'error', llmText: message };
    throw error;
  }

  const result = await call(pinned.ctx, auth, sessionId, 'reset_user_password', { userId: pinned.userId, reason }, context);
  if (result.kind !== 'ok') {
    return { kind: 'error', llmText: errorTemplate({ code: result.code, message: result.message }) };
  }

  const temp = (result.data as { temporaryPassword?: unknown } | undefined)?.temporaryPassword;
  if (typeof temp !== 'string' || temp.length === 0) {
    // Backend returned no credential — surface failure rather than promising a reveal that won't exist.
    return {
      kind: 'error',
      llmText: errorString('no_credential', 'The password was reset but no temporary credential was returned.'),
    };
  }

  // The credential goes in `secrets`, NEVER in llmText.
  return {
    kind: 'success',
    llmText: `Reset the password for ${identifier}. The temporary credential is available for one-time reveal; the user must change it at next sign-in.`,
    secrets: { temporaryPassword: temp },
    ...(typeof result.toolCallId === 'string' ? { meta: { delegantToolCallId: result.toolCallId } } : {}),
  };
}

// ============================================
// Control-plane identity writes (Operator Recipe Library M1)
//
// Unlike the Delegant-backed helpdesk handlers above, these never resolve a
// session or a Delegant connection: the org comes from the caller's auth (or
// an explicit orgId) and the whole authz ladder (site ceiling, org resolution,
// consent, budget, audit) lives in executeM365WriteActionForAuth. The
// `_sessionId` parameter is accepted only so the makeSessionAwareHandler
// signature fits. The typed action is built by the SAME explicit-field builder
// the durable release worker uses (buildWriteAction) and validated against the
// strict shared schema — input is never spread.
// ============================================
type WriteRun =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; error: string };

async function runWrite(
  auth: AuthContext,
  input: Record<string, unknown>,
  actionId: M365WriteActionId,
): Promise<WriteRun> {
  // Same org-wide governance ceiling as the Delegant pair above.
  const ceiling = siteCeilingDenied(auth);
  if (ceiling) return { ok: false, error: ceiling };
  if (!requireString(input, 'reason')) {
    return { ok: false, error: errorString('missing_reason', 'A reason is required for this action.') };
  }
  const parsed = m365WriteActionSchema.safeParse(buildWriteAction(actionId, input));
  // buildWriteAction stamps `type: actionId`; the equality check is the
  // runtime proof that only the requested mutating arm can pass.
  if (!parsed.success || parsed.data.type !== actionId) {
    return { ok: false, error: errorString('invalid_arguments', 'Invalid parameters for this Microsoft 365 action.') };
  }
  const action = parsed.data as M365MutatingAction;
  const outcome = await executeM365WriteActionForAuth(auth, action, inputOrgId(input));
  // The success arms are GUIDs, enums and booleans (strict schema at the
  // executor client); a refusal's message is a plain string, fenced like any
  // other backend error.
  return outcome.ok
    ? { ok: true, result: outcome.result as Record<string, unknown> }
    : { ok: false, error: fencedErrorString(outcome.code, outcome.message) };
}

function plainWriteHandler(actionId: M365WriteActionId) {
  return async (
    input: Record<string, unknown>,
    auth: AuthContext,
    _sessionId: string,
  ): Promise<string> => {
    const run = await runWrite(auth, input, actionId);
    return run.ok ? JSON.stringify(run.result) : run.error;
  };
}

export const m365RevokeSessionsHandler = plainWriteHandler('m365.user.revoke_sessions');
export const m365RemoveLicenseHandler = plainWriteHandler('m365.user.license.remove');
export const m365AssignLicenseHandler = plainWriteHandler('m365.user.license.assign');
export const m365RemoveFromGroupHandler = plainWriteHandler('m365.group.membership.remove');
export const m365AddToGroupHandler = plainWriteHandler('m365.group.membership.add');
export const m365RetireIntuneDeviceHandler = plainWriteHandler('m365.intune.device.retire');
export const m365SetAutoReplyHandler = plainWriteHandler('m365.user.mailbox.auto_reply');

/**
 * Secret-bearing: POST /users carries a passwordProfile, so the temporary
 * credential goes ONLY in `secrets.temporaryPassword` (mirrors
 * m365ResetPasswordHandler) and never in llmText.
 */
export async function m365CreateUserHandler(
  input: Record<string, unknown>,
  auth: AuthContext,
  _sessionId: string,
): Promise<SecretToolResult> {
  const run = await runWrite(auth, input, 'm365.user.create');
  if (!run.ok) return { kind: 'error', llmText: run.error };
  const temp = run.result.temporaryPassword;
  if (typeof temp !== 'string' || temp.length === 0) {
    return {
      kind: 'error',
      llmText: errorString('no_credential', 'The user was created but no temporary credential was returned.'),
    };
  }
  // The result schema bounds the returned UPN only by length, so it is fenced.
  const upn = typeof run.result.userPrincipalName === 'string'
    ? sanitizeUntrustedToolText(run.result.userPrincipalName)
    : 'the new user';
  return {
    kind: 'success',
    llmText: `Created M365 user ${upn}. The temporary credential is available for one-time reveal; the user must change it at first sign-in.`,
    secrets: { temporaryPassword: temp },
  };
}

// ============================================
// Typed Graph read-query tools (Task 9)
//
// Standard registry AiTools — (input, auth) => Promise<string>, registered
// into the shared `aiTools` map via registerM365Tools(aiTools) (called from
// aiTools.ts). Each tool maps its loose input onto exactly one typed
// M365ReadAction variant and delegates the entire authz ladder (site scope,
// org resolution, feature flag, connection state, rate budget, audit) to
// executeM365ReadAction — the handlers below do no authorization of their
// own beyond input shaping.
// ============================================

type M365QueryHandler = (input: Record<string, unknown>, auth: AuthContext) => Promise<string>;

/** Wrap handler in try-catch so DB/runtime errors return JSON instead of crashing.
 *  Local convention copied from aiToolsC2C.ts (not exported there either). */
function safeHandler(toolName: string, fn: M365QueryHandler): M365QueryHandler {
  return async (input, auth) => {
    try {
      return await fn(input, auth);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      console.error(`[m365:${toolName}] ${err?.constructor?.name ?? 'Error'}:`, message, err);
      return JSON.stringify({ error: 'Operation failed. Check server logs for details.' });
    }
  };
}

/** Clamp a caller-supplied limit into [1, max], falling back to `fallback`
 *  when absent/non-numeric. Same shape as aiToolsC2C.ts's clampLimit. */
function clampLimit(value: unknown, fallback: number, max: number): number {
  return Math.min(Math.max(1, Number(value) || fallback), max);
}

function inputOrgId(input: Record<string, unknown>): string | undefined {
  return typeof input.orgId === 'string' ? input.orgId : undefined;
}

/** Shared result -> wire-format serialization for every m365_query_* tool. */
function serializeM365Result(result: M365ReadActionServiceResult): string {
  if (!result.ok) {
    return JSON.stringify({ error: result.message, code: result.code, retryAfterSeconds: result.retryAfterSeconds });
  }
  if (result.kind === 'collection') {
    return JSON.stringify({
      items: result.items,
      truncated: result.truncated,
      ...(result.truncated ? { note: 'Result capped; narrow the query for more.' } : {}),
    });
  }
  return JSON.stringify({ resource: result.resource });
}

/** Validate + execute one M365ReadAction and serialize the result. Returns
 *  the generic invalid-parameters message when `action` fails the shared
 *  discriminated-union schema (e.g. a required field like groupId/siteId is
 *  missing for the requested mode). */
async function runM365ReadAction(
  action: unknown,
  auth: AuthContext,
  input: Record<string, unknown>,
): Promise<string> {
  const parsed = m365ReadActionSchema.safeParse(action);
  if (!parsed.success) return JSON.stringify({ error: 'Invalid parameters for this Microsoft 365 query.' });
  const result = await executeM365ReadAction(auth, parsed.data as M365ReadAction, inputOrgId(input));
  return serializeM365Result(result);
}

const orgIdProperty = {
  type: 'string' as const,
  description: 'Organization id; required only when the session spans multiple organizations.',
};

/** Register the 6 typed Graph read-query tools into the shared aiTools map. */
export function registerM365Tools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. m365_query_users
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Microsoft 365 users: list or get directory accounts and enabled state',
    definition: {
      name: 'm365_query_users',
      description: 'Query Microsoft 365 users (list or get one). Returns up to 50 users per page, max 4 pages (200 users). Data is read live from the customer\'s Microsoft 365 tenant.',
      input_schema: {
        type: 'object' as const,
        properties: {
          mode: { type: 'string', enum: ['list', 'get'], description: 'list to search/filter users, get to fetch one by id or UPN' },
          search: { type: 'string', description: 'Search term matched against display name / UPN (list mode)' },
          userIdOrUpn: { type: 'string', description: 'User object id or userPrincipalName (required for get mode)' },
          accountEnabled: { type: 'boolean', description: 'Filter to enabled/disabled accounts (list mode)' },
          department: { type: 'string', description: 'Filter by department (list mode)' },
          limit: { type: 'number', description: 'Max results, list mode only (default 25, max 50)' },
          orgId: orgIdProperty,
        },
        required: ['mode'],
      },
    },
    handler: safeHandler('m365_query_users', async (input, auth) => {
      const action = input.mode === 'get'
        ? { type: 'm365.user.get' as const, userIdOrUpn: String(input.userIdOrUpn ?? '') }
        : {
            type: 'm365.user.list' as const,
            ...(typeof input.search === 'string' && input.search ? { search: input.search } : {}),
            ...(typeof input.accountEnabled === 'boolean' ? { accountEnabled: input.accountEnabled } : {}),
            ...(typeof input.department === 'string' && input.department ? { department: input.department } : {}),
            pageSize: clampLimit(input.limit, 25, 50),
          };
      return runM365ReadAction(action, auth, input);
    }),
  });

  // ============================================
  // 2. m365_query_signins
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Microsoft 365 Entra sign-in activity, failed logins and conditional access outcomes',
    definition: {
      name: 'm365_query_signins',
      description: 'Query recent Microsoft 365 sign-in activity, optionally filtered to one user. Returns up to 50 sign-ins per page, max 2 pages (100 sign-ins), covering up to the last 168 hours. Data is read live from the customer\'s Microsoft 365 tenant. Requires the tenant to have Entra ID P1/P2.',
      input_schema: {
        type: 'object' as const,
        properties: {
          userPrincipalName: { type: 'string', description: 'Filter to a specific user by UPN or object id' },
          sinceHours: { type: 'number', description: 'How many hours back to look (default 24, max 168)' },
          limit: { type: 'number', description: 'Max results (default 25, max 50)' },
          orgId: orgIdProperty,
        },
        required: [],
      },
    },
    handler: safeHandler('m365_query_signins', async (input, auth) => {
      const action = {
        type: 'm365.signins.list' as const,
        ...(typeof input.userPrincipalName === 'string' && input.userPrincipalName ? { userPrincipalName: input.userPrincipalName } : {}),
        ...(typeof input.sinceHours === 'number' ? { sinceHours: input.sinceHours } : {}),
        pageSize: clampLimit(input.limit, 25, 50),
      };
      return runM365ReadAction(action, auth, input);
    }),
  });

  // ============================================
  // 3. m365_query_intune_devices
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Microsoft Intune managed devices: list or get device inventory and compliance',
    definition: {
      name: 'm365_query_intune_devices',
      description: 'Query Intune-managed devices (list or get one). Returns up to 50 devices per page, max 4 pages (200 devices). Data is read live from the customer\'s Microsoft 365 tenant.',
      input_schema: {
        type: 'object' as const,
        properties: {
          mode: { type: 'string', enum: ['list', 'get'], description: 'list to search/filter devices, get to fetch one by id' },
          // Named intuneDeviceId (not deviceId) so this Microsoft Graph/Intune
          // managed-device id — a foreign identifier, unrelated to Breeze's own
          // `devices` table — is never mistaken by the deviceArgs coverage
          // contract (aiTools.deviceArgsCoverage.contract.test.ts) for a
          // Breeze fleet device id that needs the central verifyDeviceAccess gate.
          intuneDeviceId: { type: 'string', description: 'Intune managed device id (required for get mode)' },
          complianceState: { type: 'string', enum: ['compliant', 'noncompliant', 'inGracePeriod', 'unknown'], description: 'Filter by compliance state (list mode)' },
          operatingSystem: { type: 'string', enum: ['Windows', 'macOS', 'iOS', 'Android', 'Linux'], description: 'Filter by OS (list mode)' },
          limit: { type: 'number', description: 'Max results, list mode only (default 25, max 50)' },
          orgId: orgIdProperty,
        },
        required: ['mode'],
      },
    },
    handler: safeHandler('m365_query_intune_devices', async (input, auth) => {
      const action = input.mode === 'get'
        ? { type: 'm365.intune.device.get' as const, deviceId: String(input.intuneDeviceId ?? '') }
        : {
            type: 'm365.intune.device.list' as const,
            ...(typeof input.complianceState === 'string' ? { complianceState: input.complianceState as 'compliant' | 'noncompliant' | 'inGracePeriod' | 'unknown' } : {}),
            ...(typeof input.operatingSystem === 'string' ? { operatingSystem: input.operatingSystem as 'Windows' | 'macOS' | 'iOS' | 'Android' | 'Linux' } : {}),
            pageSize: clampLimit(input.limit, 25, 50),
          };
      return runM365ReadAction(action, auth, input);
    }),
  });

  // ============================================
  // 4. m365_query_groups
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Microsoft 365 groups: list, get and view group members',
    definition: {
      name: 'm365_query_groups',
      description: 'Query Microsoft 365 groups (list, get one, or list a group\'s members). Returns up to 50 groups or 100 members per page, max 4 pages (200 groups, 400 members). Data is read live from the customer\'s Microsoft 365 tenant.',
      input_schema: {
        type: 'object' as const,
        properties: {
          mode: { type: 'string', enum: ['list', 'get', 'members'], description: 'list to search groups, get to fetch one by id, members to list a group\'s members' },
          groupId: { type: 'string', description: 'Group object id (required for get and members modes)' },
          search: { type: 'string', description: 'Search term matched against display name (list mode)' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
          orgId: orgIdProperty,
        },
        required: ['mode'],
      },
    },
    handler: safeHandler('m365_query_groups', async (input, auth) => {
      const action = input.mode === 'get'
        ? { type: 'm365.group.get' as const, groupId: String(input.groupId ?? '') }
        : input.mode === 'members'
        ? { type: 'm365.group.members.list' as const, groupId: String(input.groupId ?? ''), pageSize: clampLimit(input.limit, 25, 100) }
        : {
            type: 'm365.group.list' as const,
            ...(typeof input.search === 'string' && input.search ? { search: input.search } : {}),
            pageSize: clampLimit(input.limit, 25, 50),
          };
      return runM365ReadAction(action, auth, input);
    }),
  });

  // ============================================
  // 5. m365_query_org
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Microsoft 365 tenant organization profile and license SKU inventory',
    definition: {
      name: 'm365_query_org',
      description: 'Get the Microsoft 365 tenant\'s organization profile or its license/SKU inventory. Each call returns a single organization record or the full SKU list (no client-settable limit). Data is read live from the customer\'s Microsoft 365 tenant.',
      input_schema: {
        type: 'object' as const,
        properties: {
          include: { type: 'string', enum: ['profile', 'licenses'], description: 'profile for the organization record, licenses for assigned/consumed SKUs' },
          orgId: orgIdProperty,
        },
        required: ['include'],
      },
    },
    handler: safeHandler('m365_query_org', async (input, auth) => {
      const action = input.include === 'licenses'
        ? { type: 'm365.org.skus.list' as const }
        : { type: 'm365.org.get' as const };
      return runM365ReadAction(action, auth, input);
    }),
  });

  // ============================================
  // 6. m365_query_sites
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Microsoft SharePoint sites: search or get site details',
    definition: {
      name: 'm365_query_sites',
      description: 'Query SharePoint sites (search or get one). List mode returns a single page of results with no client-settable limit. Data is read live from the customer\'s Microsoft 365 tenant.',
      input_schema: {
        type: 'object' as const,
        properties: {
          mode: { type: 'string', enum: ['list', 'get'], description: 'list to search sites by keyword, get to fetch one by site id' },
          search: { type: 'string', description: 'Search term (required for list mode)' },
          siteId: { type: 'string', description: 'Graph composite site id, e.g. "contoso.sharepoint.com,<siteCollectionId>,<siteId>" (required for get mode)' },
          orgId: orgIdProperty,
        },
        required: ['mode'],
      },
    },
    handler: safeHandler('m365_query_sites', async (input, auth) => {
      const action = input.mode === 'get'
        ? { type: 'm365.site.get' as const, siteId: String(input.siteId ?? '') }
        : { type: 'm365.sites.list' as const, search: String(input.search ?? '') };
      return runM365ReadAction(action, auth, input);
    }),
  });
}
