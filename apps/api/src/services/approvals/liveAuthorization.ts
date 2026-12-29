/**
 * The live-authorization rule for an intent-linked approval row: whether a
 * user may still see and decide the row for an intent, read when the row is
 * returned or acted on. Every approvals read and the decide route apply it
 * (`routes/approvals.ts`), and so does the run read's inline approval
 * (`services/aiAgents/runIntentsForCaller.ts`).
 */
import type { ActionIntent } from '../../db/schema/actionIntents';
import { isAgentIntentDecideAuthorized } from '../actionIntents/intentApprovers';
import { isPartnerAxisApprover, isPartnerStaffApprover } from '../actionIntents/partnerAxisApprover';
import { partnerStaffOrgIds, statedAudience, type ApproverAudience } from '../actionIntents/partnerWideEffect';
import { canAccessOrg, userCanDecideApprovals } from '../permissions';
import { getDeciderPermissionsForOrg } from './deciderPermissions';

/** The only fields of a linked intent the live-authorization rule reads.
 * Wave 3b: agent-originated intents (`requestingAgentRunId` set) are
 * authorized per-user via `isAgentIntentDecideAuthorized`, which needs the
 * intent's id (memoization key + run lookup), actionName and arguments. */
export type LiveAuthzIntent = Pick<
  ActionIntent,
  | 'id'
  | 'status'
  | 'approvalScope'
  | 'orgId'
  | 'requestedByUserId'
  | 'requestingAgentRunId'
  // Tool catalog W04 (#5219): a FLOW-originated intent is the other
  // requester-less shape. `isAgentIntentDecideAuthorized` dispatches on
  // `requestingFlowRunId` and reads `toolSourceToolId` for a tenant-tool step.
  | 'requestingFlowRunId'
  | 'toolSourceToolId'
  | 'actionName'
  | 'arguments'
  // P2-2 (#4189): `isAgentIntentDecideAuthorized` resolves the intent's
  // target through these two before it looks at the run at all — a
  // tombstoned scope means nobody is decide-authorized.
  | 'scopeKind'
  | 'scopeDeviceId'
  | 'scopeTicketId'
>;

/** `partner`: the caller must also be who the partner needs here, with access to these organizations or to all. */
export type OrgDecideAuthorizer = (orgId: string, partner?: { audience: ApproverAudience; orgIds: readonly string[] }) => Promise<boolean>;

/**
 * "Does `userId` STILL hold `approvals:decide` + access for `orgId`?", memoised
 * per org for the lifetime of one request. A caller can have several pending
 * rows against the same org, and `getUserPermissions` is cached internally, but
 * there's no reason to redo the canAccessOrg/userCanDecideApprovals pairing per
 * row.
 *
 * Resolved in the partner that owns `orgId` (`getDeciderPermissionsForOrg`),
 * the same rule the decide core applies, so the list never offers a row the
 * decide would refuse for lack of authority.
 */
export function makeOrgDecideAuthorizer(userId: string): OrgDecideAuthorizer {
  const cache = new Map<string, Promise<boolean>>();
  return (orgId, partner) => {
    const key = [orgId, ...(partner ? [partner.audience, ...partner.orgIds] : [])].join(' ');
    let resolved = cache.get(key);
    if (!resolved) {
      resolved = getDeciderPermissionsForOrg(userId, orgId)
        .then((perms) => !!perms && canAccessOrg(perms, orgId) && userCanDecideApprovals(perms))
        .then((may) => may && (!partner || (partner.audience === 'full_partner'
          ? isPartnerAxisApprover(userId, orgId)
          : isPartnerStaffApprover(userId, partner.orgIds))));
      cache.set(key, resolved);
    }
    return resolved;
  };
}

/**
 * Per-user live authority over a SUPERVISED AGENT-originated intent (wave 3b
 * Task 6), memoised per intent id for the lifetime of one request — the
 * pending list is already per-user rows, so this runs once per visible agent
 * intent. Delegates to `isAgentIntentDecideAuthorized` (action-and-target
 * authority: the tool's full RBAC mapping AND reach over the intent's
 * concrete target — never `approvals:decide`, never requester identity, which
 * is NULL for a requester-less intent).
 */
export function makeAgentDecideAuthorizer(
  userId: string,
): (intent: LiveAuthzIntent) => Promise<boolean> {
  const cache = new Map<string, Promise<boolean>>();
  return (intent: LiveAuthzIntent) => {
    let resolved = cache.get(intent.id);
    if (!resolved) {
      resolved = isAgentIntentDecideAuthorized(userId, intent);
      cache.set(intent.id, resolved);
    }
    return resolved;
  };
}

/**
 * THE live-authorization rule for an intent-linked approval row (spec
 * docs/superpowers/specs/ai-mcp/2026-08-05-tier3-supervised-four-eyes-split-design.md
 * §4.2). Deliberately one function shared by every read surface that can hand
 * back a row's contents — `GET /pending`, `GET /pending/count`, `GET /:id` and
 * `POST /:id/assertion-challenge` — so a demoted approver can never be filtered
 * out of the list yet still fetch the same row's `actionArguments` (script
 * bodies, target user emails, device identifiers) from the detail endpoint, or
 * burn a WebAuthn challenge against it.
 *
 * A row is authorized only when its intent is still 'pending_approval' AND
 * either:
 *   - supervised: the caller is still the intent's requester (the row is
 *     always fanned out to the requester for a supervised intent, but this
 *     re-derives identity rather than trusting row ownership alone); or
 *   - four_eyes: the caller currently still holds `approvals:decide` + org
 *     access for the intent's org — an approver demoted after fan-out must
 *     stop seeing (and being able to act on) the row, exactly like the
 *     decide handler's own stale-approver re-check.
 */
export async function isIntentRowLiveAuthorized(
  intent: LiveAuthzIntent | null,
  userId: string,
  orgDecideAuthorizer: OrgDecideAuthorizer,
  agentDecideAuthorizer: (intent: LiveAuthzIntent) => Promise<boolean>,
): Promise<boolean> {
  if (!intent || intent.status !== 'pending_approval') return false;
  return isIntentRowVisibleToUser(intent, userId, orgDecideAuthorizer, agentDecideAuthorizer);
}

/**
 * The IDENTITY/PERMISSION half of the rule above, with the
 * `status === 'pending_approval'` gate lifted.
 *
 * Split out for the #6022 "Recent" view: a terminal intent (failed, rejected,
 * expired, cancelled, completed) can never be decided again, so the pending
 * gate is not what protects it — the identity and permission checks are, and
 * they are unchanged here. `isIntentRowLiveAuthorized` remains the ONLY rule
 * used by every decide-capable surface (`GET /pending`, `/pending/count`,
 * `GET /:id`, `POST /:id/assertion-challenge`); this function is used solely
 * by the read-only recent listing, so widening visibility to already-decided
 * rows can never widen the ability to act on one.
 */
export async function isIntentRowVisibleToUser(
  intent: LiveAuthzIntent | null,
  userId: string,
  orgDecideAuthorizer: OrgDecideAuthorizer,
  agentDecideAuthorizer: (intent: LiveAuthzIntent) => Promise<boolean>,
): Promise<boolean> {
  if (!intent) return false;
  // Wave 3b: an AGENT-originated intent has no requester, so the supervised
  // identity rule below can never authorize anyone for it. Supervised agent
  // rows are fanned out to action-and-target-eligible humans and re-checked
  // per user here; four_eyes agent rows keep the unchanged org
  // approvals:decide rule. (`!= null` on purpose: never routes a legacy row
  // whose projection lacks the column into the agent branch.)
  //
  // Tool catalog W04 (#5219): a FLOW-originated intent (`requestingFlowRunId`
  // set) is the same requester-less shape and takes the same branch —
  // supervised → the action-and-target pool (the decide core's own branch,
  // decideApprovalRequest.ts), four_eyes → org approvals:decide. Left on the
  // human rule it matched `requestedByUserId (NULL) === userId` for nobody.
  if (intent.requestingAgentRunId != null || intent.requestingFlowRunId != null) {
    if (intent.approvalScope !== 'supervised') return mayBeSecondPerson(intent, orgDecideAuthorizer);
    return agentDecideAuthorizer(intent);
  }
  if (intent.approvalScope === 'supervised') return intent.requestedByUserId === userId;
  return mayBeSecondPerson(intent, orgDecideAuthorizer);
}

/**
 * A four-eyes row: `approvals:decide` for the org, and for an action only the partner decides, the
 * place at the partner that decide asks for: every organization when the action reaches all of them,
 * otherwise the ones it concerns. A row an organization's user got from an earlier version shows nothing.
 * (A partner-owned row of a tool whose rows may be either's is still refused at decide.)
 */
function mayBeSecondPerson(intent: LiveAuthzIntent, orgDecideAuthorizer: OrgDecideAuthorizer): Promise<boolean> {
  const audience = statedAudience(intent.actionName, intent.arguments);
  return audience
    ? orgDecideAuthorizer(intent.orgId, { audience, orgIds: partnerStaffOrgIds(intent) })
    : orgDecideAuthorizer(intent.orgId);
}
