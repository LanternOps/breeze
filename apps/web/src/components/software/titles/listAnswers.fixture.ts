/**
 * The questions and refusals of Deny and "keep removing", as the contract of
 * the plan writes them (#15430, "Answers and questions of the inventory
 * actions"). Every web test of them reads this file, so a change of the
 * server's answer is made in one place.
 */
import type { SoftwareListTakeover } from '@breeze/shared';

export const CODE_A = 'a'.repeat(64);
export const CODE_B = 'b'.repeat(64);

export const takeover = (over: Partial<SoftwareListTakeover> = {}): SoftwareListTakeover => ({
  displaced: [
    { name: 'MSP Blocklist', partnerWide: true, deviceCount: 12 },
    { name: null, partnerWide: false, deviceCount: 1 },
  ],
  gainedDeviceCount: 13,
  futureDevices: false,
  storedRuleCount: 4,
  removing: { count: 2, rules: [{ name: 'Example Toolbar', vendor: 'Example Inc', waitHours: 24 }, { name: 'Old*', vendor: null, waitHours: 0 }] },
  ...over,
});

export const takeoverQuestion = (confirmCode = CODE_A, over: Partial<SoftwareListTakeover> = {}) => ({
  error: 'This would change which software policy decides some devices.',
  code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED',
  takeover: takeover(over),
  confirmCode,
});

export const vendorsQuestion = (
  confirmCode = CODE_A,
  titles: unknown = [{ name: 'Zoom', vendor: 'Zoom Video' }, { name: 'Zoom', vendor: 'Other Vendor' }],
) => ({
  error: 'This also denies the name from other vendors.',
  code: 'SOFTWARE_DENY_OTHER_VENDORS',
  titles,
  confirmCode,
});

export const listOffRefusal = {
  error: '"Default Blocklist" is switched off, so this answer was not saved.',
  code: 'SOFTWARE_DEFAULT_LIST_OFF',
  lists: ['Default Blocklist'],
};
export const requiredRefusal = {
  error: 'The rule "Zoom*" on the "Default Allowlist" requires this application, so nothing was saved. Remove or narrow that rule under Software policies, then try again.',
  code: 'SOFTWARE_TITLE_REQUIRED',
  rule: { name: 'Zoom*' },
};
/** The name is null for a policy that the caller may not see. */
export const managedRefusal = {
  error: 'Breeze installs this application on devices of this organization, by the configuration policy "Security Baseline", so nothing was saved. Change the security agents setting of that policy first.',
  code: 'SOFTWARE_MANAGED_BY_POLICY',
  configPolicyName: 'Security Baseline' as string | null,
};
export const notReadyRefusal = {
  error: 'Some servers are still being updated. Try again in a few minutes.',
  code: 'SOFTWARE_LIST_ANSWERS_NOT_READY',
};
export const wouldNotApplyRefusal = {
  error: 'would not apply',
  code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY',
  policyName: 'Default Blocklist',
  sameMode: false,
  winners: [{ policyId: 'p2', name: 'MSP Blocklist', mode: 'blocklist', partnerWide: true, configPolicyId: 'c1', configPolicyName: 'Baseline', deviceCount: 3 }],
};
/** "Keep removing" would start more than the chosen titles; the code does not say on which list, the text does. */
export const wouldArmAllowlist = {
  error: 'Enforcement is off on the Default Allowlist. Turning on keep removing would turn it on, and the list would then also uninstall other applications that it denies. Edit the list in the policy editor instead.',
  code: 'KEEP_REMOVING_WOULD_ARM_LIST',
  titles: [{ name: 'Example Miner', vendor: 'Example Corp' }],
};
/** The whole list has automatic uninstall on: the server names no title, and no other application need be on it. */
export const wouldArmWholeBlocklist = {
  error: 'The Default Blocklist has automatic uninstall on with enforcement off. Turning on keep removing would remove every application on it. Edit the list in the policy editor instead.',
  code: 'KEEP_REMOVING_WOULD_ARM_LIST',
};
export const wouldArmBlocklist = {
  error: 'Enforcement is off on the Default Blocklist, and other applications on it are set to be removed. Turning on keep removing would start removing them too. Edit the list in the policy editor instead.',
  code: 'KEEP_REMOVING_WOULD_ARM_LIST',
  titles: [{ name: 'Paused App', vendor: null }],
};
