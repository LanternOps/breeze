/**
 * The codes with which the API refuses a change that hands devices to another
 * configuration policy, one for each right that policy can need. MFA_REQUIRED
 * is not among them: every write can answer it, and it has a text of its own.
 * Shared by the API, which answers them, and the web client, which explains
 * them where a device group is deleted. Leaf module, no imports.
 */
export const POLICY_HANDOVER_REFUSAL_CODES = [
  'SCRIPTS_EXECUTE_REQUIRED',
  'SCRIPT_NOT_ACCESSIBLE',
  'SOFTWARE_DEPLOY_EXECUTE_REQUIRED',
  'AUTOMATION_EXECUTE_REQUIRED',
  'ARM_REMOVE_EXECUTE_DENIED',
  'DEVICES_EXECUTE_REQUIRED',
  'PAM_MANAGE_POLICY_REQUIRED',
] as const;

export type PolicyHandoverRefusalCode = (typeof POLICY_HANDOVER_REFUSAL_CODES)[number];

export function isPolicyHandoverRefusal(code: string): code is PolicyHandoverRefusalCode {
  return (POLICY_HANDOVER_REFUSAL_CODES as readonly string[]).includes(code);
}
