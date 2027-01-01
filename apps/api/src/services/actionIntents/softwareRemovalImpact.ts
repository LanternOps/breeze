/**
 * #8959 W7 / #14795: the impact line of an assistant software removal
 * (`manage_software_inventory` action `remove`). A light leaf so the intent
 * service (the stored approval summary) and the chat approval card
 * (approvalCardDetail.ts) say the same thing without the card importing the
 * intent service. The approval is for the listed devices only (the pin); the
 * card and the Action approvals page name them from `deviceList` /
 * `targetDeviceList`.
 */
export function describeSoftwareRemovalImpact(input: Record<string, unknown>): string {
  const name = typeof input.softwareName === 'string' && input.softwareName.trim() ? `"${input.softwareName.trim()}"` : 'this application';
  const count = Array.isArray(input.deviceIds) ? new Set(input.deviceIds).size : 0;
  const listed = count > 0 ? `the ${count} listed device${count === 1 ? '' : 's'}` : 'the listed devices';
  // Keep removing in the glossary's words (docs/agents/ui-coherence.md section 2).
  const keep = input.keepRemoving === true
    ? " Also turns on Keep removing: the application is added to the organization's Default Blocklist and is uninstalled"
      + ' from every device that list governs whenever it is found again, while enforcement is on.'
    : '';
  return `Uninstalls ${name} from ${listed}, and from no other device. An uninstall cannot be undone.${keep}`;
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
export function quoted(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/["\u201c\u201d\u201e\u201f\u00ab\u00bb]/g, "'").replace(/[\p{C}\p{Z}]+/gu, ' ').trim();
  return text ? `"${text}"` : null;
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
  const vendor = quoted(input.vendor);
  const title = `${quoted(input.softwareName) ?? 'this application'}${vendor ? ` (vendor ${vendor})` : ''}`;
  const org = quoted(orgName) ?? 'this organization';
  return action === 'stop_removal'
    ? `Stops the running removals of ${title} in ${org}: uninstalls no device has started are cancelled. Nothing is reinstalled, and keep removing stays as it is.`
    : `Turns keep removing off for ${title} in ${org} and cancels its queued automatic uninstalls. The application is not taken off the Default Blocklist. Removals a person started are not stopped.`;
}
