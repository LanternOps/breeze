import { PARTNER_SCOPE_ONLY_TOOLS, PARTNER_WIDE_ONLY_TOOLS } from '../partnerWideAccess';

/**
 * Who may be the second person on a four-eyes action, beside `approvals:decide`. A leaf (its
 * one import is dependency-free too), for the reason `orgWideGovernanceTools.ts` is one:
 * fan-out, decide and release sit in different import graphs, and most intents should pay for
 * this with a lookup. The reads live in `partnerAxisApprover.ts`.
 *
 * An intent's approvers are keyed on `action_intents.org_id`: the organization's own
 * `approvals:decide` holders and the partner's staff who reach it. Two groups of actions need
 * a narrower one:
 *
 *  - `PARTNER_WIDE_EFFECT_ACTIONS`: the effect reaches past one organization. Raising it took
 *    `canManagePartnerWidePolicies`, and the second person clears the same bar: partner staff
 *    with access to every organization.
 *  - `isPartnerSideAction`: the action's own handler refuses an organization login (an invoice,
 *    a contract, a purchase, what the portal shows). The organization is the other party to it,
 *    so the second person is partner staff who reach that organization. Moving a ticket belongs
 *    here too: it lands in another organization, which the first one cannot answer for.
 *
 * With one such person at the partner, that person asked: the sole-approver path then applies
 * (`decideApprovalRequest.ts`), with its fresh proof and its own audit outcome.
 *
 * `approverAudience.contract.test.ts` makes every four-eyes action state which group it is in.
 */
/** A registry value for a tool whose every call reaches past one org. */
export const EVERY_CALL = 'every_call' as const;

export const PARTNER_WIDE_EFFECT_ACTIONS: ReadonlyMap<string, ReadonlySet<string> | typeof EVERY_CALL> = new Map<
  string,
  ReadonlySet<string> | typeof EVERY_CALL
>([
  // Deleting a baseline cascades every org's override; an override stays in its org.
  ['manage_ai_agent_schedules', new Set(['delete'])],
  // Soft-deletes the partner itself. The tool has no `action`.
  ['delete_tenant', EVERY_CALL],
  // Always the partner's: a new organization, its books, its mail routing, its templates.
  ['manage_organizations', new Set(['create_org'])],
  ['manage_accounting_sync', new Set(['push', 'push_bulk'])],
  ['manage_ticket_config', new Set(['delete_domain'])],
  ['manage_ticket_response_templates', new Set(['delete'])],
  // The partner's or one organization's: the row (or `ownerScope`) says which.
  ['manage_notification_channels', new Set(['delete'])],
  ['manage_ticket_forms', new Set(['delete'])],
  ['manage_ticket_checklist_templates', new Set(['delete'])],
  ['manage_compliance_policies', new Set(['deactivate'])],
  ['manage_security_policies', new Set(['create'])],
]);

/**
 * True when this `(tool, arguments)` is in the registry. Answers "worth reading the
 * row", not "is partner-wide": `intentRequiresPartnerAxisApprover` decides that.
 */
export function mayHavePartnerWideEffect(
  toolName: string,
  args: Record<string, unknown> | null | undefined,
): boolean {
  const entry = PARTNER_WIDE_EFFECT_ACTIONS.get(toolName);
  if (entry === undefined) return false;
  if (entry === EVERY_CALL) return true;
  const action = args?.action;
  return typeof action === 'string' && entry.has(action);
}

/** Single actions whose handler refuses an organization login, on tools that otherwise accept one. */
const PARTNER_SIDE_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['manage_organizations', new Set(['create_org', 'update_org'])],
  ['manage_tickets', new Set(['move_org'])],
]);

/** Registered partner-wide actions on a row, or an input, that may instead be one organization's. */
export const OWNER_DECIDES: ReadonlySet<string> = new Set([
  'manage_ai_agent_schedules', 'manage_security_policies', 'manage_notification_channels', 'manage_ticket_forms',
  'manage_ticket_checklist_templates', 'manage_compliance_policies',
]);

/**
 * True when the action's handler refuses an organization login. The two tool lists are held to
 * the handlers by `partnerWideOnlyTools.contract.test.ts`, which runs every one of them.
 */
export function isPartnerSideAction(toolName: string, args: Record<string, unknown> | null | undefined): boolean {
  if (PARTNER_SCOPE_ONLY_TOOLS.has(toolName) || PARTNER_WIDE_ONLY_TOOLS.get(toolName) === 'any_scope') return true;
  const action = args?.action;
  return typeof action === 'string' && PARTNER_SIDE_ACTIONS.get(toolName)?.has(action) === true;
}

/**
 * The audience as far as the call itself states it, without a read: null when a row decides, and
 * when the organization may. Decide reads the row instead of `ownerScope`; the two differ only for a
 * call that states the wrong owner, which its handler refuses.
 */
export function statedAudience(toolName: string, args: Record<string, unknown> | null | undefined): ApproverAudience | null {
  if (mayHavePartnerWideEffect(toolName, args) && (!OWNER_DECIDES.has(toolName) || args?.ownerScope === 'partner')) return 'full_partner';
  return isPartnerSideAction(toolName, args) ? 'partner_staff' : null;
}

/** The organizations partner staff must reach to answer for this call: the intent's, and one it moves something into. */
export function partnerStaffOrgIds(intent: { actionName: string; arguments: Record<string, unknown> | null | undefined; orgId: string }): string[] {
  const args = intent.arguments ?? {};
  const into = intent.actionName === 'manage_tickets' && args.action === 'move_org' ? args.targetOrgId : undefined;
  return typeof into === 'string' && into !== intent.orgId ? [intent.orgId, into] : [intent.orgId];
}

/** Who the second person must be; null = any `approvals:decide` holder for the organization. */
export type ApproverAudience = 'full_partner' | 'partner_staff';

/** On the approval card, wherever the action was filed from. */
export const PARTNER_LEVEL_APPROVER_NOTE = 'This needs a partner-level approver.';
export const PARTNER_STAFF_APPROVER_NOTE = 'This needs an approver at the partner, not at the organization.';

/** The decide route's and the release's refusal token. */
export const APPROVER_SCOPE_REQUIRED = 'approver_scope_required';

export const APPROVER_SCOPE_REQUIRED_MESSAGE =
  'This approval affects every organization under the partner, so it needs a partner-level approver with access to all organizations.';

/** The same two, for an action that is the partner's side of one organization's business. */
export const PARTNER_APPROVER_REQUIRED = 'partner_approver_required';

export const PARTNER_APPROVER_REQUIRED_MESSAGE =
  'This action is the partner\'s own, so someone at the partner needs to approve it, not the organization it concerns.';

export function approverRefusal(audience: ApproverAudience): { error: string; message: string } {
  return audience === 'full_partner'
    ? { error: APPROVER_SCOPE_REQUIRED, message: APPROVER_SCOPE_REQUIRED_MESSAGE }
    : { error: PARTNER_APPROVER_REQUIRED, message: PARTNER_APPROVER_REQUIRED_MESSAGE };
}
