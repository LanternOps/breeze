/**
 * Which releases take the requester's partner axis. A dependency-free leaf, for
 * the reason `partnerWideEffect.ts` is one: the actor rebuild (actorContext.ts)
 * and the release revalidation (revalidateRelease.ts) both ask, and the answer
 * must not pull either one's import graph into the other.
 */
import { EVERY_CALL } from './partnerWideEffect';

/**
 * Full-control W16 (#6786, Decision 8; #11135): the tool/actions whose handler needs the requester's PARTNER axis at a
 * durable release. A release otherwise rebuilds the requester on the organization axis, so these would fail closed at
 * a worker release while the same approved intent succeeds inline, and a four-eyes approval can easily outlive the
 * session that filed it.
 *
 *  - `manage_ai_agent_schedules`: a baseline is partner-wide, and `assertAgentWriteAllowed` needs
 *    `canManagePartnerWidePolicies`.
 *  - `manage_org_portal_settings:set_sensitive_access`: the tool is partner or system scope, as its route is.
 *  - `delete_tenant` (every call; the tool has no `action`): the handler needs a partner-scoped key or full partner
 *    access (`partnerWideGateRefusesTool`). A key-filed intent is rebuilt from the live key in actorContext.ts, never here.
 *
 *  - Every other four-eyes action whose approver must be partner staff (`partnerWideEffect.ts`): money, orders, portal
 *    disclosure, organizations, the partner's own ticketing and policy rows. Their handlers refuse the organization axis,
 *    or decide by `partnerOrgAccess`.
 *
 * Every four-eyes action with a partner approver must be released on the partner axis too, or the approval is spent on a
 * release that refuses; partnerAxisRelease.contract.test.ts and approverAudience.contract.test.ts hold the lists together.
 *
 * Only a `user_session` origin whose CURRENT permissions resolve on the intent's own partner takes the axis, and
 * `partnerOrgAccess` is that live membership, so a member since narrowed to `selected` fails the partner-wide gate at
 * release. Everyone else keeps the organization axis and fails closed. It carries no session epochs. Org reach stays
 * `[intent.orgId]`: the axis adds partner authority, not org reach.
 */
export const PARTNER_AXIS_RELEASE_ACTIONS: ReadonlyMap<string, readonly string[] | typeof EVERY_CALL> = new Map<
  string,
  readonly string[] | typeof EVERY_CALL
>([
  ['manage_ai_agent_schedules', ['create', 'update', 'delete']],
  ['manage_org_portal_settings', ['set_sensitive_access']],
  ['delete_tenant', EVERY_CALL],
  ['manage_invoices', ['issue', 'void', 'record_payment', 'void_payment']],
  ['manage_contracts', ['activate', 'cancel', 'generate_invoice']],
  ['manage_quotes', ['send']],
  ['manage_pax8_orders', ['submit']],
  ['manage_accounting_sync', ['push', 'push_bulk']],
  ['manage_organizations', ['create_org', 'update_org']],
  ['manage_ticket_config', ['delete_domain']],
  ['manage_ticket_forms', ['delete']],
  ['manage_ticket_checklist_templates', ['delete']],
  ['manage_ticket_response_templates', ['delete']],
  ['manage_notification_channels', ['delete']],
  ['manage_compliance_policies', ['deactivate']],
  ['manage_security_policies', ['create']],
]);

/** True when this `(tool, arguments)` is released on the requester's partner axis (origin aside). */
export function releaseActionTakesPartnerAxis(
  toolName: string,
  args: Record<string, unknown> | null | undefined,
): boolean {
  const actions = PARTNER_AXIS_RELEASE_ACTIONS.get(toolName);
  if (actions === undefined) return false;
  if (actions === EVERY_CALL) return true;
  const action = args?.action;
  return typeof action === 'string' && actions.includes(action);
}
