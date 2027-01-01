/**
 * #8959 W7 / #14795: the impact line of an assistant software removal
 * (`manage_software_inventory` action `remove`). A light leaf so the intent
 * service (the stored approval summary) and the chat approval card
 * (approvalCardDetail.ts) say the same thing without the card importing the
 * intent service. The approval is for the listed devices only (the pin); the
 * card and the Action approvals page name them from `deviceList` /
 * `targetDeviceList`. Also the line of a Deny, and what either of them changes for
 * other policies (#15430).
 */
import type { SoftwareListConfirm } from '@breeze/shared/types';
import type { DenialFacts } from '../softwareInventoryDenial';

export function describeSoftwareRemovalImpact(input: Record<string, unknown>, denial?: DenialForApproval): string {
  const name = typeof input.softwareName === 'string' && input.softwareName.trim() ? `"${input.softwareName.trim()}"` : 'this application';
  const count = Array.isArray(input.deviceIds) ? new Set(input.deviceIds).size : 0;
  const listed = count > 0 ? `the ${count} listed device${count === 1 ? '' : 's'}` : 'the listed devices';
  // Keep removing in the glossary's words (docs/agents/ui-coherence.md section 2).
  const onAllowlist = denial && denial !== 'unreadable' && denial.deniedOn ? denial : null;
  const keep = input.keepRemoving === true
    ? ` Also turns on Keep removing: the application is added to the organization's ${onAllowlist ? 'Default Allowlist as denied' : 'Default Blocklist'} and is uninstalled`
      + ' from every device that list governs whenever it is found again, while enforcement is on.'
      + (onAllowlist?.turnsEnforcementOn
        ? ' Enforcement is turned on for that list. It is refused if that would also install an application, or uninstall any other one.'
        : '')
    : '';
  return `Uninstalls ${name} from ${listed}, and from no other device. An uninstall cannot be undone.${keep}${keep ? denialSentences(input, denial) : ''}`;
}

/** What a Deny or Keep removing changes beside its own entry; `unreadable` when it could not be read. */
export type DenialForApproval = DenialFacts | 'unreadable' | null;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** The first `max` of `parts`, and how many of `total` are not named. */
function named(parts: string[], total: number, max: number): string {
  const shown = parts.slice(0, max);
  const more = total - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

/**
 * The facts of the questions in plain words (#15430): the policies that lose
 * devices, the devices, and the stored rules that remove software. A policy
 * whose name the approver may not see reads "another policy".
 */
function denialSentences(input: Record<string, unknown>, denial: DenialForApproval | undefined): string {
  if (!denial) return '';
  if (denial === 'unreadable') return ' What this changes for other policies and devices could not be read: check the software policies before you approve.';
  const out: string[] = [];
  const { takeover, otherVendors, alsoDeniedOn } = denial;
  if (alsoDeniedOn) {
    out.push(`The application is also denied on the ${alsoDeniedOn.name}${alsoDeniedOn.uninstalls
      ? ', which is enforced with automatic uninstall on, so it is uninstalled from the devices that list decides as well'
      : ''}.`);
  }
  if (takeover) {
    const { displaced, gainedDeviceCount: gained, removing } = takeover;
    if (gained > 0) {
      const losers = displaced.map((policy) => `${policy.deviceCount} from ${quoted(policy.name) ?? 'another policy'}`);
      out.push(`The Default Blocklist then decides ${plural(gained, 'device')} that it does not decide now${losers.length > 0 ? `: ${named(losers, losers.length, 10)}` : ''}.`);
    }
    if (takeover.futureDevices) out.push('It also decides devices that are added later.');
    if (takeover.storedRuleCount > 0) out.push(`${plural(takeover.storedRuleCount, 'rule')} already stored on it ${takeover.storedRuleCount === 1 ? 'comes' : 'come'} into force there.`);
    if (removing.count > 0) {
      const rules = removing.rules.map((rule) => `${quoted(rule.name) ?? 'an application'}${quoted(rule.vendor) ? ` (vendor ${quoted(rule.vendor)})` : ''} ${
        rule.waitHours > 0 ? `after ${plural(rule.waitHours, 'hour')}` : 'without a wait'}`);
      out.push(`${plural(removing.count, 'rule removes', 'rules remove')} software from these devices: ${named(rules, removing.count, 20)}.`);
    }
  }
  if (otherVendors) {
    const vendors = otherVendors.titles.map((title) => quoted(title.vendor) ?? 'another vendor');
    out.push(`The entry has no vendor, so it also covers the application from ${plural(otherVendors.titleCount, 'vendor')}: ${named(vendors, otherVendors.titleCount, 20)}.`);
  }
  const confirm = (input.confirm ?? {}) as SoftwareListConfirm;
  if ((takeover && !confirm.takeover) || (otherVendors && !confirm.otherVendors)) {
    const done = input.action === 'remove' ? 'removed and denied' : 'denied';
    out.push('As long as these changes stand, nothing is saved and the assistant has to ask for them in an approval of its own.'
      + ` If they are gone by then, the application is ${done} as described.`);
  }
  return out.length > 0 ? ` ${out.join(' ')}` : '';
}

/** What a Deny does, and what it changes beside its own entry. The stored approval summary and the chat approval card both use it. */
export function describeDenyImpact(input: Record<string, unknown>, orgName: string | null | undefined, denial?: DenialForApproval): string {
  const where = denial && denial !== 'unreadable' && denial.deniedOn
    ? 'it goes on the Default Allowlist as denied, because that list decides the devices'
    // With a second list its own sentence below says so.
    : `it is added to the Default Blocklist${denial && denial !== 'unreadable' && denial.alsoDeniedOn ? '' : ', and to the Default Allowlist as denied if the organization uses one'}`;
  return `Denies ${titleInWords(input)} in ${quoted(orgName) ?? 'this organization'}: ${where}. Every rule of its own`
    + ` that allows or requires it leaves the default lists.${denialSentences(input, denial)}`;
}

/** What an Approve does. It changes no device and no other title, so there is nothing to read for it (#15443). */
export function describeApproveImpact(input: Record<string, unknown>, orgName: string | null | undefined): string {
  return `Approves ${titleInWords(input)} in ${quoted(orgName) ?? 'this organization'}: it is allowed on the Default Allowlist if the organization uses one,`
    + ' and recorded as approved on the Default Blocklist if there is one, beside the denied applications. Without either list a Default Blocklist is created for the record,'
    + ' which applies to no device. Every denial of its own leaves the default lists, and its queued automatic uninstalls are cancelled. Nothing is installed or uninstalled.';
}

/** The supervised inventory actions that act on one title in one organization and list no devices (#14640). */
export function isTitleInOrgAction(action: unknown): action is 'stop_removal' | 'keep_removing_off' {
  return action === 'stop_removal' || action === 'keep_removing_off';
}

/**
 * A title, vendor or organization name in quotes. These come from devices or
 * people, so a quote, a control character or a direction mark in one cannot
 * end the quoted part and read as a sentence of the approval.
 */
function quoted(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/["\u201c\u201d\u201e\u201f\u00ab\u00bb]/g, "'").replace(/[\p{C}\p{Z}]+/gu, ' ').trim();
  return text ? `"${text}"` : null;
}

function titleInWords(input: Record<string, unknown>): string {
  const vendor = quoted(input.vendor);
  return `${quoted(input.softwareName) ?? 'this application'}${vendor ? ` (vendor ${vendor})` : ''}`;
}

/**
 * #14640: what `stop_removal` or `keep_removing_off` does, naming the title and
 * the organization. The stored approval summary and the chat approval card both
 * use it, as `describeSoftwareRemovalImpact` for `remove`.
 */
export function describeTitleInOrgImpact(
  action: 'stop_removal' | 'keep_removing_off',
  input: Record<string, unknown>,
  orgName: string | null | undefined,
): string {
  const title = titleInWords(input);
  const org = quoted(orgName) ?? 'this organization';
  return action === 'stop_removal'
    ? `Stops the running removals of ${title} in ${org}: uninstalls no device has started are cancelled. Nothing is reinstalled, and keep removing stays as it is.`
    : `Turns keep removing off for ${title} in ${org} and cancels its queued automatic uninstalls. The application is not taken off the Default Blocklist. Removals a person started are not stopped.`;
}
