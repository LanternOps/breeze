import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { users } from '../../db/schema/users';
import { apiKeys } from '../../db/schema/apiKeys';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import { devices } from '../../db/schema/devices';
import { tickets } from '../../db/schema/portal';
import { invoices } from '../../db/schema/invoices';
import type { ActionIntent } from '../../db/schema/actionIntents';
import { isMcpOriginIntent } from '../mcpIntentEligibility';
import { deserializeAiOrigin } from '@breeze/shared';
import {
  AgentRunOwnershipError,
  buildAgentAuthContext,
} from '../aiAgents/agentAuthContext';
import { IntentScopeLostError, resolveIntentTargetDevice, resolveIntentTargetTicket } from './intentTargetScope';
import { releaseActionTakesPartnerAxis } from './partnerAxisReleaseActions';
import { getUserPermissions, canAccessOrg as permsCanAccessOrg } from '../permissions';
import { buildOrgAccessClosures, siteAccessCheck, type AuthContext } from '../../middleware/auth';
import { UNASSIGNED_POOL_ORG_TYPE } from '../unassignedPool/orgType';
import type { TokenPayload } from '../jwt';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tool/action pairs that are TENANT-SHAPE MUTATIONS whose approved intent
 * names a target org distinct from the intent's own (source) org (#4650).
 * The tool's own handler (e.g. `aiToolsTicketing.ts`'s `move_org`) gates on
 * `auth.canAccessOrg(targetOrgId)`, but every release-time `AuthContext`
 * below is otherwise pinned to `accessibleOrgIds: [intent.orgId]` — so
 * without this allowlist that gate is unreachable for EVERY approved
 * cross-org move, not just unauthorized ones.
 *
 * Keyed `toolName -> action -> argument key holding the target org id`.
 * ONLY a tool/action pair listed here is eligible for the widening below;
 * every other tool/action keeps the single-org `accessibleOrgIds` it always
 * had. Adding an entry here is a deliberate widening of release-time trust —
 * pair it with the same three integration-test properties this fix
 * introduced: an approved release of the new tool/action succeeds
 * cross-org, no OTHER tool/action gets the widening, and an approver/agent
 * without access to the recorded target org is still refused.
 *
 * The widening below independently re-verifies the target org's CURRENT
 * partner against the releasing identity's own partner before granting
 * access — but that bounds WHO gets to widen, not what the tool is then
 * allowed to do with it. A new entry's TOOL HANDLER must independently
 * enforce its own tenancy boundary on the target (same-partner, or whatever
 * the mutation's actual constraint is) before executing — `move_org`'s own
 * `moveTicketOrg` (ticketService.ts) does this by re-fetching both orgs
 * under a row lock and rejecting a cross-partner move — never assume the
 * widening bound alone is a substitute for the tool's own check.
 */
const TENANT_MUTATION_TARGET_ORG_ARG: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  manage_tickets: { move_org: 'targetOrgId' },
};

/**
 * Resolves the persisted target-org id for a tenant-shape-mutation intent by
 * reading ONLY the intent's immutable `arguments` snapshot — captured verbatim
 * from the tool-call input at intent CREATION time and blocked from later
 * edits by `action_intents_immutable_trg`. Never re-derives the target from a
 * live lookup of the ticket/device's CURRENT org: that value can legitimately
 * change between approval and release (a second, unrelated moveOrg), and
 * trusting it would let release-time access follow a target the four-eyes
 * approval never saw — the exact TOCTOU the immutable snapshot exists to
 * close.
 *
 * Returns null for any intent whose tool/action is not in the allowlist
 * above, or whose recorded target-org argument is missing or not a string.
 */
/**
 * Full-control W08 (#6778, quorum QW4/QW5): the ONE tool/action whose release must carry the REQUESTER's
 * live session epochs and real axis. `apply_topology_template:apply` freezes its actor with
 * `freezeApplicationActor`, which needs a `user_session` principal whose token carries `aep` / `mep`, and
 * re-validates that actor later (`currentApplicationAuthority`: epochs, `users.partnerId`, and for an
 * organization-scoped actor `users.orgId`). The synthesised release token has neither epoch, so without this the
 * approved application could never run.
 *
 * What the epochs mean here: a revocation fence FROM RELEASE ONWARD (the deferred application refuses if the
 * requester signs out or changes MFA after the release). They are NOT proof of a fresh MFA and do NOT invalidate
 * an approval that predates an epoch change. Restricted to `user_session` origins: an MCP credential, an agent or
 * an unknown origin never gets them.
 */
export const SESSION_EPOCH_RELEASE_ACTIONS: ReadonlyMap<string, string> = new Map([['apply_topology_template', 'apply']]);

export function releaseCarriesSessionEpochs(
  intent: Pick<ActionIntent, 'actionName' | 'arguments'>,
  principal: AuthContext['principal'],
): boolean {
  const action = SESSION_EPOCH_RELEASE_ACTIONS.get(intent.actionName);
  return action !== undefined && intent.arguments.action === action && principal.kind === 'user_session';
}

export { PARTNER_AXIS_RELEASE_ACTIONS, releaseActionTakesPartnerAxis } from './partnerAxisReleaseActions';

function releaseNamesPartnerAxis(intent: Pick<ActionIntent, 'actionName' | 'arguments' | 'originPrincipalKind'>): boolean {
  return releaseActionTakesPartnerAxis(intent.actionName, intent.arguments)
    && intent.originPrincipalKind === 'user_session';
}

export function resolveTenantMutationTargetOrgId(intent: ActionIntent): string | null {
  // Reads the plain `action` key, same default `aiGuardrails.resolveActionForTool`
  // (TOOL_ACTION_INPUT_KEYS) falls back to — NOT imported from that module on
  // purpose: `services/aiGuardrails.ts` pulls in the full tool-registry import
  // graph (down to `db/schema`), and this module (like
  // `actionIntents/durableRelease.ts`) stays a light leaf so its narrowly-
  // mocked unit test suite doesn't have to mock that graph too. Every entry
  // in the allowlist above is presently a base-key tool (`manage_tickets`
  // does not appear in `TOOL_ACTION_INPUT_KEYS`) — add a matching override
  // here if a future entry ever needs one.
  const actionValue = intent.arguments.action;
  if (typeof actionValue !== 'string') return null;
  const argKey = TENANT_MUTATION_TARGET_ORG_ARG[intent.actionName]?.[actionValue];
  if (!argKey) return null;
  const raw = intent.arguments[argKey];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/**
 * Rebuilds the acting `AuthContext` for a stored action intent at RELEASE
 * time (spec docs/superpowers/specs/ai-mcp/2026-07-18-action-intents-approval-layer-design.md
 * §5) — the release worker's trust boundary: a reconstructed identity is
 * about to execute a real, privileged Tier-3 action, so this must fail
 * CLOSED on any doubt. Returns `null` on ANY validation failure; the caller
 * (`jobs/intentReleaseWorker.ts`) maps a `null` result to intent
 * `failed: actor_invalid` and never falls back to a looser context.
 *
 * Reuses `buildOrgAccessClosures` + `siteAccessCheck` (middleware/auth.ts) —
 * the SAME closure factories `authMiddleware` uses to build the request-path
 * AuthContext — so org/site access semantics can never drift between "live
 * request" and "durable release" execution.
 *
 * ONE typed exception escapes instead of collapsing to `null`:
 * `IntentScopeLostError` (P2-2, #4189), when an agent intent's device SCOPE
 * is gone. It is distinguished from `null`/`actor_invalid` on purpose —
 * `revalidateApprovedIntentForRelease` maps it to the terminal
 * `agent_scope_lost` errorCode the controller ruling names, which tells an
 * operator "the target device went away", not "the actor is broken".
 */
export async function buildAuthContextForIntent(intent: ActionIntent): Promise<AuthContext | null> {
  // B-W04 (#6158, D-B26): an intent filed by an MCP credential is rebuilt
  // from that LIVE credential with the same function the MCP call used —
  // never the user-owned rebuild below, which would widen an org-pinned key
  // to a target org and synthesize `mfa: true`. This first branch serves all
  // three callers (release revalidation, the worker's M365 headless dispatch,
  // the supervised approve-time RBAC re-check). Dynamic import keeps this
  // module a light leaf (see resolveTenantMutationTargetOrgId above).
  if (isMcpOriginIntent(intent)) {
    const { rebuildMcpOriginAuthContext } = await import('../mcpPrincipalAuth');
    const rebuilt = await rebuildMcpOriginAuthContext(intent);
    return 'error' in rebuilt ? null : rebuilt.auth;
  }

  if (intent.requestedByUserId) {
    return buildUserOwnedAuthContext(intent, intent.requestedByUserId);
  }

  if (intent.requestingApiKeyId) {
    return buildApiKeyOwnedAuthContext(intent, intent.requestingApiKeyId);
  }

  // The migration's action_intents_one_actor_chk CHECK guarantees exactly
  // one of requestedByUserId/requestingApiKeyId/requestingAgentRunId/
  // requestingFlowRunId is set.
  // An agent-originated intent reconstructs the RUN's agent identity (wave
  // 3b): structural, never a user token — checkToolPermission keeps denying
  // the resulting principal, and release authority is checkAgentReleaseAuthority.
  if (intent.requestingAgentRunId) {
    return buildAgentOwnedAuthContext(intent, intent.requestingAgentRunId);
  }
  // Tool catalog W04 (#5219): a flow-originated intent (requestingFlowRunId,
  // the fourth actor root) rebuilds the RUN's flow principal — structural,
  // never a user token (checkToolPermission keeps denying it). Any refusal
  // (run gone, run in an org the flow does not own) is `null` ⇒ actor_invalid.
  // Dynamic import: keeps this module a light leaf (see the MCP branch above).
  if (intent.requestingFlowRunId) {
    const { checkFlowReleaseAuthority } = await import('../flows/releaseAuthority');
    const authority = await checkFlowReleaseAuthority(intent);
    if (!authority.ok) {
      console.error(`[actorContext] intent ${intent.id} flow release authority refused (${authority.code}) — failing closed`);
      return null;
    }
    return authority.auth;
  }
  console.error(
    `[actorContext] intent ${intent.id} has no actor column set (requestedByUserId/requestingApiKeyId/requestingAgentRunId all NULL) — data-integrity violation`,
  );
  return null;
}

/**
 * Maps the intent's recorded origin principal onto an AuthContext principal.
 *
 * 'unknown' rows predate the discriminator and their true origin is not
 * recoverable. They map to the `unknown` kind — NOT to `system`. Conflating
 * the two would mean a future gate trusting internal system callers would also
 * trust every historical record, turning a fail-closed marker into an
 * escalation. `unknown` is trusted by nothing.
 */
export function originPrincipalFor(intent: ActionIntent): AuthContext['principal'] {
  switch (intent.originPrincipalKind) {
    case 'user_session':
      return { kind: 'user_session' };
    case 'client_user':
      return { kind: 'client_user' };
    case 'api_key':
      return { kind: 'api_key', apiKeyId: intent.originPrincipalId ?? undefined };
    case 'oauth_grant':
      return { kind: 'oauth_grant', grantId: intent.originPrincipalId ?? undefined };
    case 'agent':
      return { kind: 'agent' };
    case 'helper':
      return { kind: 'helper' };
    case 'system':
      return { kind: 'system', reason: 'intent-origin-system' };
    case 'ai_agent':
      // agentId is originPrincipalId; runId is the FK column. Both are
      // REQUIRED on the principal type — an agent intent without them cannot
      // exist (action_intents_agent_origin_chk), so falling to 'unknown' here
      // would only hide corruption.
      return intent.requestingAgentRunId && intent.originPrincipalId
        ? {
            kind: 'ai_agent',
            agentId: intent.originPrincipalId,
            runId: intent.requestingAgentRunId,
          }
        : { kind: 'unknown' };
    case 'flow':
      // Tool catalog W04 (#5219): the stored origin of a parked Tier-3 flow
      // step. flowId is originPrincipalId; runId is the FK column. Both are
      // REQUIRED on the principal type — a flow intent without them is
      // corruption and stays untrusted (`unknown`).
      return intent.requestingFlowRunId && intent.originPrincipalId
        ? { kind: 'flow', flowId: intent.originPrincipalId, runId: intent.requestingFlowRunId }
        : { kind: 'unknown' };
    default: {
      // Compile-time exhaustiveness: when the origin-kind union widens again,
      // this assignment errors instead of silently downgrading the new kind
      // to `unknown` — exactly the drift the doc comment above warns about.
      const _exhaustive: 'unknown' = intent.originPrincipalKind;
      void _exhaustive;
      return { kind: 'unknown' };
    }
  }
}

/**
 * #4177 (W04): the APPROVER's own AuthContext for releasing an agent-originated
 * intent whose action creates a row a real user must own (today
 * `manage_tickets:log_time_entry` — `time_entries.user_id` is a users FK).
 *
 * Same revalidation as a user-owned intent (account active, current
 * permissions still reach `intent.orgId`, same-partner target widening) —
 * the approver read the proposal and accepted the work as theirs, so they
 * must be able to stand behind it NOW, not just at decision time. `null` ⇒
 * the worker fails the release closed (`actor_invalid`).
 *
 * The principal is `user_session`, NOT the intent's recorded `ai_agent`
 * origin: this context executes AS the human who approved (the tool handler
 * refuses the ai_agent principal on exactly this action), and the decision
 * itself is what put the human present. The AI origin still travels on
 * `aiOrigin` so dispatch attribution is not lost.
 *
 * The context is PARTNER-scoped, and the approver must resolve on the
 * partner axis (a `partner_users` member of `intent.partnerId`). `time_entries`
 * is a partner-axis table (RLS Shape 3: `breeze_has_partner_access(partner_id)`)
 * and its own HTTP surface is `requireScope('partner', 'system')` — an
 * org-axis approver (a customer-side user) can never log time through the UI
 * and must not be able to through a release either. The generic user-owned
 * builder synthesises `scope: 'organization'` (accessiblePartnerIds = []),
 * under which the insert is an RLS violation — proven live by
 * aiTimeEntryProposal.integration.test.ts before this branch existed.
 */
export async function buildApproverAuthContextForIntent(
  intent: ActionIntent,
  approverUserId: string,
): Promise<AuthContext | null> {
  return buildUserOwnedAuthContext(intent, approverUserId, {
    principal: { kind: 'user_session' },
    requirePartnerAxis: true,
  });
}

/**
 * W5 PR C (#5220): the APPROVER of a chat Tier-3 flow-tool intent, rebuilt at
 * release to become the run's triggerer. Unlike `buildApproverAuthContextForIntent`
 * this does NOT require the partner axis: starting a flow writes no
 * partner-axis row, and the run start (`startToolRun` → `authorizeRunTriggerer`)
 * resolves the approver's permissions in the run org on either axis — so an
 * internal-IT org admin (org-axis membership) can approve their own org's
 * flows. Same revalidation as every user-owned rebuild: account active,
 * CURRENT permissions reach the intent org, live `allowedSiteIds`.
 */
export async function buildFlowToolApproverAuthContext(
  intent: ActionIntent,
  approverUserId: string,
): Promise<AuthContext | null> {
  return buildUserOwnedAuthContext(intent, approverUserId, { principal: { kind: 'user_session' } });
}

/**
 * Recipe Library E4 (#6169): a HUMAN AuthContext for a named user in a task's
 * org, used by the AI Operator coordinator to mint the two human-shaped
 * intents of plan approval (plan D-E4-2): the `operator_plan` intent under the
 * task's REQUESTER, and each child effect under the plan's APPROVER.
 *
 * It runs exactly the revalidation a release does (`buildUserOwnedAuthContext`:
 * account active, CURRENT permissions still reach the org, org-axis scope,
 * live `allowedSiteIds`) — there is deliberately no second user rebuild. The
 * principal is `user_session` because a human is the authority on both
 * intents; the AI origin travels on `aiOrigin` so the dispatch is still
 * attributed to the AI Operator. `null` ⇒ the caller must not mint.
 */
export async function buildTaskActorAuthContext(args: {
  orgId: string;
  partnerId: string | null;
  userId: string;
}): Promise<AuthContext | null> {
  // Only the fields `buildUserOwnedAuthContext` reads. `arguments: {}` makes
  // the tenant-mutation widening a no-op; the ai_origin columns attribute the
  // context to the AI agent lane without naming a run.
  const pseudoIntent = {
    id: '00000000-0000-0000-0000-000000000000',
    orgId: args.orgId,
    partnerId: args.partnerId,
    actionName: 'operator_plan',
    arguments: {},
    originPrincipalKind: 'user_session',
    originPrincipalId: null,
    requestingAgentRunId: null,
    aiOriginKind: 'ai_agent',
    aiOriginSessionId: null,
    aiOriginAgentRunId: null,
  } as unknown as ActionIntent;
  return runOutsideDbContext(() =>
    buildUserOwnedAuthContext(pseudoIntent, args.userId, { principal: { kind: 'user_session' } }));
}

async function buildUserOwnedAuthContext(
  intent: ActionIntent,
  userId: string,
  overrides: { principal?: AuthContext['principal']; requirePartnerAxis?: boolean } = {},
): Promise<AuthContext | null> {
  return withSystemDbAccessContext(async (): Promise<AuthContext | null> => {
    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        status: users.status,
        isPlatformAdmin: users.isPlatformAdmin,
        authEpoch: users.authEpoch,
        mfaEpoch: users.mfaEpoch,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    // Not found, invited (never completed setup), or disabled — the account
    // no longer stands behind the action it requested/approved.
    if (!user || user.status !== 'active') {
      return null;
    }

    // The core revalidation: resolve the actor's CURRENT permission set for
    // this org and fail closed if they can no longer reach intent.orgId.
    //
    // partnerId is threaded through (CRITICAL-2b): a partner-scope requester
    // (the primary MSP persona) has no organization_users row at all — their
    // role lives in partner_users — so passing only { orgId } resolves NO role
    // and getUserPermissions returns null for every partner-scope requester,
    // failing release closed even though the requester still legitimately has
    // access. intent.partnerId is the denormalized value createActionIntent
    // persists from the requester's auth at creation time (see
    // intentService.ts).
    //
    // A release that takes the partner axis by name hands the handler `partnerOrgAccess` from this read, and the
    // handler's partner-wide gate trusts it. It is read past the per-process permission cache, so a requester narrowed
    // in the last few minutes is not released on a stale grant when the cross-process invalidation did not land.
    const permsContext = { partnerId: intent.partnerId ?? undefined, orgId: intent.orgId };
    const perms = releaseActionTakesPartnerAxis(intent.actionName, intent.arguments)
      ? await getUserPermissions(userId, permsContext, { bypassCache: true })
      : await getUserPermissions(userId, permsContext);
    if (!perms) {
      return null;
    }

    // getUserPermissions returning non-null is NOT sufficient: for a
    // partner-scope requester it resolves the PARTNER axis (partner_users),
    // which carries org_access='selected' + an allowedOrgIds list but does
    // NOT itself verify intent.orgId is still in that list. A partner tech
    // whose selected-org list was narrowed to drop intent.orgId (while their
    // partner membership + tool RBAC stay intact) would otherwise be handed a
    // synthesized accessibleOrgIds:[intent.orgId] below and execute against an
    // org they can no longer reach. canAccessOrg re-applies the exact
    // all/none/selected org-access gate, so a narrowed actor fails release
    // closed. (Org-axis actors trivially pass — canAccessOrg checks
    // perms.orgId === intent.orgId, which resolveOrgAxis only returns on a
    // live membership row.) The one org a selected-access member reaches
    // without it being on their list is the partner's own Quick Support org.
    if (!permsCanAccessOrg(perms, intent.orgId)) {
      if (perms.scope !== 'partner' || perms.orgAccess !== 'selected' || !perms.partnerId) return null;
      const { isLiveQuickSupportOrgOf } = await import('../quickSupportOrg');
      if (!(await isLiveQuickSupportOrgOf(perms.partnerId, intent.orgId))) return null;
    }

    // #4177: a user-owned release runs partner-scoped (see
    // buildApproverAuthContextForIntent). Fail closed unless the approver's
    // CURRENT permissions resolved on the partner axis for the intent's own
    // partner — never widen an org-axis member to partner scope.
    const partnerAxis = overrides.requirePartnerAxis === true;
    if (partnerAxis && (perms.scope !== 'partner' || !intent.partnerId || perms.partnerId !== intent.partnerId)) {
      return null;
    }
    const principal = overrides.principal ?? originPrincipalFor(intent);
    const carryEpochs = releaseCarriesSessionEpochs(intent, principal);
    // W08-D2 / QW5: a requester who resolves on the intent's own partner axis keeps that axis for the epoch-carrying
    // release (a partner user has no `users.orgId`, which an organization-scoped actor is revalidated against).
    const carriedPartnerAxis = carryEpochs && perms.scope === 'partner' && !!intent.partnerId && perms.partnerId === intent.partnerId;
    // W16 Decision 8: the named actions keep the requester's axis the same way, without the epochs.
    const namedPartnerAxis = releaseNamesPartnerAxis(intent) && perms.scope === 'partner' && !!intent.partnerId && perms.partnerId === intent.partnerId;
    const scope: 'partner' | 'organization' = partnerAxis || carriedPartnerAxis || namedPartnerAxis ? 'partner' : 'organization';

    // #4650: for an allowlisted tenant-shape-mutation tool/action (e.g.
    // manage_tickets:move_org), widen accessibleOrgIds to also cover the
    // TARGET org recorded on the intent at creation time — but ONLY when
    // this same requester's already-resolved `perms` can reach it too.
    // Reusing `permsCanAccessOrg` (not a new check) means the bound is
    // exactly the same all/selected/none partner org-access gate applied to
    // intent.orgId two lines up: an org-axis requester (whose `perms.orgId`
    // is fixed to their one org) never widens, and a partner-axis requester
    // widens only within their own org-access grant. A requester who cannot
    // reach the target keeps the single-org accessibleOrgIds, so the tool's
    // existing `auth.canAccessOrg(targetOrgId)` gate 403s exactly as before
    // — now for the RIGHT reason (this approver really lacks target-org
    // access) instead of unconditionally.
    //
    // `permsCanAccessOrg` ALONE is not a tenancy check: for an `orgAccess:
    // 'all'` partner requester it returns true for literally any org id, with
    // no read of which partner that org actually belongs to (unlike the
    // request-time equivalent, `computeAccessibleOrgIds` in middleware/auth.ts,
    // which filters by `organizations.partnerId` before ever handing out
    // `accessibleOrgIds`). So a second, independent check confirms the
    // recorded target org's CURRENT partner matches `intent.partnerId` —
    // mirroring the agent-owned path below, which does the same live lookup
    // for exactly this reason. Without it, a future allowlist entry whose
    // tool handler lacks its own same-partner guard (unlike
    // `moveTicketOrg`'s independent check, which is what makes the CURRENT
    // single entry safe even without this) would hand an `orgAccess: 'all'`
    // requester a genuinely cross-partner `accessibleOrgIds` widening.
    const targetOrgId = resolveTenantMutationTargetOrgId(intent);
    let accessibleOrgIds = [intent.orgId];
    if (targetOrgId && targetOrgId !== intent.orgId && permsCanAccessOrg(perms, targetOrgId)) {
      const [targetOrg] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, targetOrgId))
        .limit(1);
      if (targetOrg && intent.partnerId && targetOrg.partnerId === intent.partnerId) {
        accessibleOrgIds = [intent.orgId, targetOrgId];
      }
    }
    // A bulk push names invoices of several of the partner's organizations, and its approver answers for
    // all of them. Reach follows the rows, under the same two checks as above.
    if (scope === 'partner' && intent.partnerId && intent.actionName === 'manage_accounting_sync' && intent.arguments.action === 'push_bulk') {
      const invoiceIds = Array.isArray(intent.arguments.invoiceIds)
        ? intent.arguments.invoiceIds.filter((id): id is string => typeof id === 'string' && UUID_RE.test(id)) : [];
      const rows = invoiceIds.length === 0 ? [] : await db
        .selectDistinct({ orgId: invoices.orgId })
        .from(invoices)
        .innerJoin(organizations, eq(organizations.id, invoices.orgId))
        // The organizations a live session reaches (`computeAccessibleOrgIds`), no more.
        .where(and(
          inArray(invoices.id, invoiceIds), eq(invoices.partnerId, intent.partnerId), eq(organizations.partnerId, intent.partnerId),
          inArray(organizations.status, ['active', 'trial']), ne(organizations.type, UNASSIGNED_POOL_ORG_TYPE), isNull(organizations.deletedAt),
        ));
      accessibleOrgIds = [...new Set([...accessibleOrgIds, ...rows.map((row) => row.orgId).filter((orgId) => permsCanAccessOrg(perms, orgId))])];
    }

    const { orgCondition, canAccessOrg } = buildOrgAccessClosures(accessibleOrgIds);
    const allowedSiteIds = perms.allowedSiteIds;

    // Synthesized, not re-verified downstream: executeTool's device/org
    // gates key off the closures + accessibleOrgIds below, not off `token`
    // contents (see the module doc). `roleId` is still populated from the
    // freshly-resolved perms (not null) so that IF any future code path
    // re-checks `auth.token.roleId` — aiGuardrails.checkToolPermission /
    // checkPermissionRequirements treat `roleId === null` as a fail-OPEN
    // helper-session bypass — a reconstructed release-worker context can
    // never accidentally inherit that bypass.
    const token: TokenPayload = {
      sub: userId,
      email: user.email,
      roleId: perms.roleId,
      orgId: intent.orgId,
      partnerId: intent.partnerId ?? null,
      scope,
      type: 'access',
      mfa: true,
      ...(carryEpochs ? { aep: user.authEpoch, mep: user.mfaEpoch } : {}),
    };

    return {
      // Read the RECORDED origin, never a derivation. The actor columns
      // cannot stand in for it (`requested_by_user_id` is written for every
      // intent, holding the key's CREATOR for API-key callers; and
      // `requesting_api_key_id` is never written at all), and `source` is a
      // lossy proxy with only two values. Reconstructing `user_session` from
      // `requestedByUserId` would launder an autonomous caller into an
      // interactive one at release time.
      //
      // 'unknown' (pre-discriminator rows) is preserved as-is rather than
      // being softened to user_session — a human-required gate must fail on
      // it. It is NOT a valid AuthContext principal, so it maps to the
      // closest fail-closed kind and is refused by any interactive gate.
      //
      // The ONE sanctioned override is `buildApproverAuthContextForIntent`
      // (#4177), which executes as the approving human on purpose.
      principal,
      // #5022 W01: read the AI origin back off the intent's own columns. This
      // context is synthesised from the `users` row, so a chat-minted origin
      // would otherwise be lost across the durable approval boundary — the
      // approved action would dispatch unattributed. `deserializeAiOrigin`
      // refuses to reconstruct anything from ids without a kind.
      ...(deserializeAiOrigin(intent) ? { aiOrigin: deserializeAiOrigin(intent) } : {}),
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        isPlatformAdmin: user.isPlatformAdmin,
      },
      token,
      // action_intents.partner_id is a denormalized, ops-only field (Shape 1
      // / org axis — see db/schema/actionIntents.ts's header comment), not
      // an authorization axis, and may be null. It is carried onto the
      // AuthContext for parity with a live org-scope token but never gates
      // anything here — org access is entirely via accessibleOrgIds /
      // orgCondition below.
      partnerId: intent.partnerId ?? null,
      orgId: intent.orgId,
      scope,
      accessibleOrgIds,
      orgCondition,
      canAccessOrg,
      allowedSiteIds,
      canAccessSite: siteAccessCheck(allowedSiteIds),
      // Full-control W14 PR B (#6784, PR B quorum QB6): the partner-wide authority gate
      // (canManagePartnerWidePolicies) reads this, and a released partner-axis action used to arrive without it, so
      // every partner-wide write failed closed at a durable release even for a full-partner administrator. It comes
      // from the CURRENT partner membership resolved above (perms is the partner axis whenever scope is 'partner':
      // partnerAxis / carriedPartnerAxis both require it), never from the one-org accessibleOrgIds list, and an
      // org-axis release carries none.
      partnerOrgAccess: scope === 'partner' && perms.scope === 'partner' ? perms.orgAccess ?? null : null,
    };
  });
}

/**
 * Agent-owned intents (`requesting_agent_run_id` set, `source: 'ai_agent'`,
 * wave 3b). Reconstructs the RUN's agent AuthContext — the same shape PR 3c's
 * runner will hold live — via `buildAgentAuthContext`, whose
 * `assertRunOwnership` re-proves the agent→run→org lineage at release time.
 * Any doubt (missing run/agent/org, run pointing at another org or agent than
 * the intent records, ownership mismatch) maps to `null` ⇒ `actor_invalid`,
 * the same fail-closed shape as the other branches.
 *
 * The context carries `token: null` and an attribution-only synthetic user;
 * `checkToolPermission`/`checkPermissionRequirements` continue to deny the
 * `ai_agent` principal outright — release authority for agent intents is the
 * separate structural check in `agentReleaseAuthority.ts`.
 */
async function buildAgentOwnedAuthContext(
  intent: ActionIntent,
  runId: string,
): Promise<AuthContext | null> {
  // runOutsideDbContext is load-bearing: the release worker runs with no
  // ambient request context (where a bare system wrapper is fine), but the
  // inline chat release path calls this INSIDE a request context, where
  // withSystemDbAccessContext alone is a passthrough to the ambient org
  // scope (db/index.ts ~440) and these cross-axis reads would be denied.
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async (): Promise<AuthContext | null> => {
      const [run] = await db
        .select({
          id: aiAgentRuns.id,
          agentId: aiAgentRuns.agentId,
          orgId: aiAgentRuns.orgId,
          deviceId: aiAgentRuns.deviceId,
        })
        .from(aiAgentRuns)
        .where(eq(aiAgentRuns.id, runId))
        .limit(1);
      if (!run) {
        console.error(
          `[actorContext] intent ${intent.id} references agent run ${runId}, which does not exist — failing closed`,
        );
        return null;
      }
      // The composite FK (requesting_agent_run_id, org_id) →
      // ai_agent_runs(id, org_id) guarantees the org match, and
      // action_intents_agent_origin_chk pins originPrincipalId. Assert both
      // anyway so a future schema change fails loud instead of executing an
      // intent under the wrong run's identity.
      if (run.orgId !== intent.orgId || run.agentId !== intent.originPrincipalId) {
        console.error(
          `[actorContext] intent ${intent.id} run ${runId} lineage mismatch `
          + `(run.orgId=${run.orgId} intent.orgId=${intent.orgId} `
          + `run.agentId=${run.agentId} originPrincipalId=${intent.originPrincipalId}) — failing closed`,
        );
        return null;
      }
      const [agent] = await db
        .select({
          id: aiAgents.id,
          orgId: aiAgents.orgId,
          partnerId: aiAgents.partnerId,
          name: aiAgents.name,
          kind: aiAgents.kind,
        })
        .from(aiAgents)
        .where(eq(aiAgents.id, run.agentId))
        .limit(1);
      if (!agent) {
        return null;
      }
      const [org] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, run.orgId))
        .limit(1);
      if (!org) {
        return null;
      }
      // P2-2 (#4189): the intent's TARGET device, not the run's. A sweep run
      // is device-less and pins its intents one device at a time via
      // scope_kind/scope_device_id; a tombstoned scope (device deleted, or
      // detached by a moveOrg) can never be released, so fail closed here
      // rather than silently falling back to the run's own (null) device,
      // which would rebuild an UNSCOPED, org-wide agent context.
      const target = resolveIntentTargetDevice(intent, run);
      if (target.kind === 'tombstone') {
        throw new IntentScopeLostError(
          `agent_scope_lost: intent ${intent.id} is device-scoped but its scope_device_id was tombstoned`,
        );
      }
      // The device's CURRENT site, not the site at proposal time — spec §3.2
      // pins a device-bound run to its device's site, and release must
      // reflect where the device lives NOW.
      let deviceSiteId: string | null = null;
      if (target.kind === 'scope') {
        // Controller ruling (P2-2 A3): for a SCOPED target the device must
        // still exist AND still belong to the intent's org — a device
        // org-move that landed through the DB-side cascade rather than the
        // HTTP moveOrg route leaves scope_device_id set, and this is the
        // backstop. Treated exactly like a tombstone.
        const [device] = await db
          .select({ orgId: devices.orgId, siteId: devices.siteId })
          .from(devices)
          .where(eq(devices.id, target.deviceId))
          .limit(1);
        if (!device || device.orgId !== intent.orgId) {
          throw new IntentScopeLostError(
            `agent_scope_lost: intent ${intent.id}'s scoped device ${target.deviceId} is missing or no longer in org ${intent.orgId}`,
          );
        }
        deviceSiteId = device.siteId ?? null;
      } else if (target.deviceId) {
        const [device] = await db
          .select({ siteId: devices.siteId })
          .from(devices)
          .where(eq(devices.id, target.deviceId))
          .limit(1);
        deviceSiteId = device?.siteId ?? null;
      }

      // P2-4 (Task A3, #4189/#4191): the TICKET-scope mirror of the device
      // check above. `resolveIntentTargetTicket` never falls back to
      // anything (there is no run-level "own ticket" to fall back to — see
      // its doc comment in intentTargetScope.ts), so 'none' here just means
      // this intent has no ticket target at all, and the branch is a no-op.
      const ticketTarget = resolveIntentTargetTicket(intent);
      if (ticketTarget.kind === 'tombstone') {
        throw new IntentScopeLostError(
          `agent_scope_lost: intent ${intent.id} is ticket-scoped but its scope_ticket_id was tombstoned`,
        );
      }
      if (ticketTarget.kind === 'scope') {
        const [ticket] = await db
          .select({ id: tickets.id, orgId: tickets.orgId, status: tickets.status, deletedAt: tickets.deletedAt })
          .from(tickets)
          .where(eq(tickets.id, ticketTarget.ticketId))
          .limit(1);
        // Missing, soft-deleted, moved to another org, or closed — all
        // treated exactly like a lost device scope. `resolved` is
        // deliberately EXCLUDED from this list: resolution-note drafts
        // (`manage_tickets:draft`, kind `draftResolutionNote`) are the
        // motivating case for proposing against a ticket that has already
        // moved to `resolved`, and every other ticket-triage tool call is
        // equally valid against a resolved (not yet closed) ticket.
        if (
          !ticket
          || ticket.deletedAt !== null
          || ticket.orgId !== intent.orgId
          || ticket.status === 'closed'
        ) {
          throw new IntentScopeLostError(
            `agent_scope_lost: intent ${intent.id}'s scoped ticket ${ticketTarget.ticketId} is missing, deleted, closed, or no longer in org ${intent.orgId}`,
          );
        }
      }

      // #4650: same allowlisted widening as the user-owned path above, bounded
      // to the ACTING AGENT's own scope (never the human approver's) — this
      // AuthContext executes AS the agent. An org-scoped agent (agent.orgId
      // !== null) is never eligible: its home IS a single org, so it can
      // never legitimately reach a different one. A partner-scoped agent
      // (agent.orgId === null) may widen only when the recorded target org's
      // CURRENT partner ownership matches the agent's own partnerId. A live
      // lookup here is correct, not the TOCTOU the target-org id itself must
      // avoid — an org's partner assignment changing between approval and
      // release is exactly the kind of access change release-time
      // revalidation exists to catch (mirrors permsCanAccessOrg's re-check
      // above, and the FK-guaranteed run/org/agent lineage asserts earlier in
      // this function).
      const targetOrgId = resolveTenantMutationTargetOrgId(intent);
      let releaseAccessibleOrgIds: string[] = [intent.orgId];
      if (targetOrgId && targetOrgId !== intent.orgId && agent.orgId === null && agent.partnerId) {
        const [targetOrg] = await db
          .select({ partnerId: organizations.partnerId })
          .from(organizations)
          .where(eq(organizations.id, targetOrgId))
          .limit(1);
        if (targetOrg?.partnerId === agent.partnerId) {
          releaseAccessibleOrgIds = [intent.orgId, targetOrgId];
        }
      }

      try {
        const agentContext = buildAgentAuthContext(
          {
            id: agent.id,
            orgId: agent.orgId,
            partnerId: agent.partnerId,
            name: agent.name,
            kind: agent.kind,
          },
          // The run row's own deviceId is deliberately NOT used here: the
          // rebuilt context is pinned to the intent's target device (and its
          // site), which for a scoped intent is not the run's.
          { id: run.id, orgId: run.orgId, deviceId: target.deviceId, deviceSiteId },
          { id: run.orgId, partnerId: org.partnerId },
        );
        // #5022 W01: prefer the PERSISTED origin over the freshly-minted one.
        // Both branches then read from the same durable fact, and a run whose
        // intent was created from a chat session keeps the session pointer.
        const persistedOrigin = deserializeAiOrigin(intent);
        const withOrigin = persistedOrigin
          ? { ...agentContext, aiOrigin: persistedOrigin }
          : agentContext;
        if (releaseAccessibleOrgIds.length === 1) {
          return withOrigin;
        }
        const { orgCondition, canAccessOrg } = buildOrgAccessClosures(releaseAccessibleOrgIds);
        return { ...withOrigin, accessibleOrgIds: releaseAccessibleOrgIds, orgCondition, canAccessOrg };
      } catch (error) {
        if (error instanceof AgentRunOwnershipError) {
          console.error(
            `[actorContext] intent ${intent.id} run ${runId}: ${error.message} — failing closed`,
          );
          return null;
        }
        throw error;
      }
    }),
  );
}

/**
 * API-key-owned intents (`requesting_api_key_id` set, `source: 'mcp_api'`).
 * DEFENSIVE branch only. In the current Plan 1 delivery,
 * `createActionIntent` (services/actionIntents/intentService.ts) always
 * attributes an intent to `auth.user.id` — every caller reaching it today
 * (the chat SDK) authenticates as a user — so `requesting_api_key_id` is
 * never actually set on a stored intent yet. The `mcp_api` MCP `tools/call`
 * → intent wiring that WOULD populate this field ships in Plan 2 (the MCP
 * cutover, spec §6.2), which also has to decide how an api-key-owned
 * intent's scopes/site restrictions get carried onto the released
 * AuthContext — mirroring middleware/apiKeyAuth.ts's apiKeyAuthMiddleware /
 * the `buildAuthFromApiKey` reconstruction in routes/mcpServer.ts. Rather
 * than fork a partial, untested copy of that (non-exported, ~90-line)
 * logic now, this checks the key is still live and then fails closed with a
 * clear signal — Plan 2 replaces this branch with the full rebuild.
 */
async function buildApiKeyOwnedAuthContext(
  intent: ActionIntent,
  apiKeyId: string,
): Promise<AuthContext | null> {
  return withSystemDbAccessContext(async (): Promise<AuthContext | null> => {
    const [key] = await db
      .select({ id: apiKeys.id, status: apiKeys.status })
      .from(apiKeys)
      .where(eq(apiKeys.id, apiKeyId))
      .limit(1);

    if (!key || key.status !== 'active') {
      return null;
    }

    console.error(
      `[actorContext] intent ${intent.id} is api-key-owned (key ${apiKeyId}) — full context `
      + 'rebuild is not implemented until Plan 2 (MCP cutover); failing closed to actor_invalid',
    );
    return null;
  });
}
