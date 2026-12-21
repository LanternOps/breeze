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
  const devices = count > 0 ? `the ${count} listed device${count === 1 ? '' : 's'}` : 'the listed devices';
  // Keep removing in the glossary's words (docs/agents/ui-coherence.md section 2).
  const keep = input.keepRemoving === true
    ? " Also turns on Keep removing: the application is added to the organization's Default Blocklist and is uninstalled"
      + ' from every device that list governs whenever it is found again, while enforcement is on.'
    : '';
  return `Uninstalls ${name} from ${devices}, and from no other device. An uninstall cannot be undone.${keep}`;
}
