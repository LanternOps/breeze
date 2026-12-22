/**
 * The grace period, in hours, of a software policy whose `remediationOptions`
 * set none: the compliance worker waits this long before an automatic uninstall
 * or install, and the policy editor shows it for such a policy (#14840).
 */
export const SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS = 0;

/**
 * The grace period, in hours, the policy editor fills in for a new policy, and
 * for a stored one without a grace period when its enforcement is first turned
 * on there (#14840). Written with the save; the worker never assumes it.
 */
export const SOFTWARE_POLICY_NEW_GRACE_PERIOD_HOURS = 24;
