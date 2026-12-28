/**
 * Intents that may NEVER clear four_eyes through the sole-operator
 * self-approval fallback.
 *
 * The sole-operator branch lets a requester who is the ONLY eligible approver
 * approve their own four_eyes intent at assurance level 3. Some intents need a
 * second person whatever factor the requester holds, so they require a
 * distinct approver or are refused:
 *
 *   - a PAM elevation (`request_elevation`): self-granted local admin with no
 *     second person in the trail;
 *   - a Wisp-lane promotion (`manage_ai_agents` / `authorize_supervised_key`
 *     with `lane: 'wisp'`, #12956 W03a plan D7): a Wisp promotion is a
 *     two-person record by definition, so an org with one eligible operator
 *     stays on Ask.
 *
 * Both call sites pass the intent's stored arguments:
 *   - fan-out (`intentService.ts`): the requester-owned row is never created;
 *     the intent is cancelled with `no_eligible_approvers`.
 *   - decide (`approvals/decideApprovalRequest.ts`): a self-approve is
 *     refused with `self_approval_forbidden` (belt-and-braces over the
 *     fan-out). A self-DENY stays available.
 *
 * Kept in its own module (not `intentApprovers.ts`) because many suites mock
 * that module with an explicit factory, which would silently drop a new
 * export and turn the check into a TypeError.
 */
const SOLE_OPERATOR_SELF_APPROVAL_FORBIDDEN_ACTIONS: ReadonlySet<string> = new Set([
  'request_elevation',
]);

/**
 * #12956 W03a (review B-1): the sentence every carrier hands back when a tool
 * call asks for a Wisp promotion (createActionIntent's
 * `wisp_promotion_route_only`). It says where a promotion is requested. Kept
 * here, in a module suites do not mock, because the MCP refusal table reads it
 * at load.
 */
export const WISP_PROMOTION_ROUTE_ONLY_MESSAGE =
  'A Wisp promotion can only be requested by a person, from the "What Wisp proposed" section of the Breeze AI '
  + 'Impact page, and a second person approves it there. Nothing was filed.';

/**
 * A Wisp-lane promotion request: `manage_ai_agents` / `authorize_supervised_key`
 * whose arguments carry `lane: 'wisp'`. Also read by createActionIntent (only
 * the promote route may file one) and by the approval copy (aiGuardrails.ts,
 * intentService.ts), so every place that treats the lane differently agrees on
 * what it is.
 */
export function isWispLanePromotion(actionName: string, args: unknown): boolean {
  if (actionName !== 'manage_ai_agents') return false;
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  return record.action === 'authorize_supervised_key' && record.lane === 'wisp';
}

export function isSoleOperatorSelfApprovalForbidden(actionName: string, args: unknown): boolean {
  return SOLE_OPERATOR_SELF_APPROVAL_FORBIDDEN_ACTIONS.has(actionName) || isWispLanePromotion(actionName, args);
}
