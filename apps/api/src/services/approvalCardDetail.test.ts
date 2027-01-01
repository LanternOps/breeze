import { describe, expect, it } from 'vitest';
import { buildImpactSummary } from './actionIntents/intentService';
import type { DenialForApproval } from './actionIntents/softwareRemovalImpact';
import { checkGuardrails } from './aiGuardrails';
import { buildApprovalCardDetail } from './approvalCardDetail';

// #14795: the chat card of an assistant removal carries the approval's impact line (how many devices, and what Keep
// removing does), so the count and the keep-removing sentence stay on the card even when the device names cannot
// be loaded. The device names themselves travel as the structured `deviceList`.
describe('buildApprovalCardDetail: manage_software_inventory remove (#14795)', () => {
  const input = { action: 'remove', orgId: 'o1', softwareName: 'Zoom', deviceIds: ['d1', 'd2'] };

  it('is the impact line, counting the pinned devices', () => {
    expect(buildApprovalCardDetail('manage_software_inventory', 'remove', input))
      .toBe('Uninstalls "Zoom" from the 2 listed devices, and from no other device. An uninstall cannot be undone.');
  });

  it('says what Keep removing does when it is set', () => {
    expect(buildApprovalCardDetail('manage_software_inventory', 'remove', { ...input, keepRemoving: true }))
      .toContain('Also turns on Keep removing');
  });

  it('is null for the other inventory actions', () => {
    expect(buildApprovalCardDetail('manage_software_inventory', 'clear', { action: 'clear', softwareName: 'Zoom' })).toBeNull();
  });
});

// #14640: the headline of these two names only the tool and the action, so the card says which application, in which
// organization, and what will happen. The stored approval summary is built by the same function.
describe('buildApprovalCardDetail: stop_removal and keep_removing_off (#14640)', () => {
  const card = (action: string, over: Record<string, unknown> = {}, orgName: string | null = 'Acme Dental') =>
    buildApprovalCardDetail('manage_software_inventory', action, { action, orgId: 'o1', softwareName: 'Zoom', vendor: 'Zoom Video', ...over }, { orgName });

  it('keep_removing_off names the title and the organization, and says what happens', () => {
    expect(card('keep_removing_off')).toBe(
      'Turns keep removing off for "Zoom" (vendor "Zoom Video") in "Acme Dental" and cancels its queued automatic uninstalls.'
      + ' The application is not taken off the Default Blocklist. Removals a person started are not stopped.',
    );
  });

  it('stop_removal names the title and the organization, and says what happens', () => {
    expect(card('stop_removal', { vendor: undefined })).toBe(
      'Stops the running removals of "Zoom" in "Acme Dental": uninstalls no device has started are cancelled.'
      + ' Nothing is reinstalled, and keep removing stays as it is.',
    );
  });

  it.each(['keep_removing_off', 'stop_removal'])('%s: is the stored summary, word for word', (action) => {
    const input = { action, orgId: 'o1', softwareName: 'Zoom', vendor: 'Zoom Video' };
    for (const orgName of ['Acme Dental', null]) {
      expect(buildApprovalCardDetail('manage_software_inventory', action, input, { orgName }))
        .toBe(buildImpactSummary('manage_software_inventory', input, checkGuardrails('manage_software_inventory', input), { orgName }));
    }
  });

  it('still says what happens when the organization name could not be read', () => {
    expect(card('keep_removing_off', {}, null)).toContain('for "Zoom" (vendor "Zoom Video") in this organization and cancels');
  });

  it('a title, vendor or organization name cannot close its quotes and add a sentence', () => {
    const text = card('stop_removal', { softwareName: 'Zoom". Nothing\nhappens. "', vendor: 'V\u202e"x' }, 'Acme" and "B')!;
    expect(text).toContain('of "Zoom\'. Nothing happens. \'" (vendor "V \'x") in "Acme\' and \'B": uninstalls');
  });
});

// #15430: a Deny and Keep removing can take devices from another policy and start stored removals. The approver reads it.
describe('the approval card names the policies, the devices and the rules that would remove software', () => {
  const takeover = {
    displaced: [{ name: 'Front office', partnerWide: false, deviceCount: 3 }, { name: null, partnerWide: true, deviceCount: 1 }],
    gainedDeviceCount: 5, futureDevices: true, storedRuleCount: 4,
    removing: { count: 3, rules: [{ name: 'Old Tool', vendor: 'Old Corp', waitHours: 24 }, { name: 'Toolbar', vendor: null, waitHours: 0 }] },
  };
  const otherVendors = { titles: [{ name: 'Zoom', vendor: 'Vendor B' }], titleCount: 2 };
  const confirm = { takeover: 'a', otherVendors: 'b' };
  const FACTS = ' The Default Blocklist then decides 5 devices that it does not decide now: 3 from "Front office", 1 from another policy.'
    + ' It also decides devices that are added later. 4 rules already stored on it come into force there.'
    + ' 3 rules remove software from these devices: "Old Tool" (vendor "Old Corp") after 24 hours, "Toolbar" without a wait and 1 more.'
    + ' The entry has no vendor, so it also covers the application from 2 vendors: "Vendor B" and 1 more.';
  const DENY = 'Denies "Zoom" in "Acme Dental": it is added to the Default Blocklist, and to the Default Allowlist as denied if the organization uses one. Every rule of its own that allows or requires it leaves the default lists.';
  const deny = { action: 'deny', orgId: 'o1', softwareName: 'Zoom' };
  const remove = { action: 'remove', orgId: 'o1', softwareName: 'Zoom', deviceIds: ['d1'], keepRemoving: true };
  const card = (input: Record<string, unknown>, denial: DenialForApproval = { takeover, otherVendors }) =>
    buildApprovalCardDetail('manage_software_inventory', input.action as string, input, { orgName: 'Acme Dental', denial });

  it('deny', () => {
    expect(card({ ...deny, confirm })).toBe(DENY + FACTS);
    expect(card(deny, null)).toBe(DENY);
  });

  it('a deny where the allowlist decides says that the title goes on it as denied', () => {
    const text = card(deny, { takeover: null, otherVendors: null, deniedOn: 'Default Allowlist' })!;
    expect(text).toContain('it goes on the Default Allowlist as denied, because that list decides the devices.');
    expect(text).not.toContain('Default Blocklist');
  });

  it('approve says where the answer is recorded and that nothing else changes', () => {
    const text = card({ ...deny, action: 'approve' })!;
    expect(text).toMatch(/^Approves "Zoom" in "Acme Dental": it is allowed on the Default Allowlist if the organization uses one, and recorded as approved on the Default Blocklist if there is one, beside the denied applications\./);
    expect(text).toMatch(/Nothing is installed or uninstalled\.$/);
  });

  it('remove with keepRemoving, and never a removal without it', () => {
    expect(card({ ...remove, confirm })).toMatch(/^Uninstalls "Zoom" from the 1 listed device/);
    expect(card({ ...remove, confirm })!.endsWith(FACTS)).toBe(true);
    expect(card({ ...remove, keepRemoving: false })).not.toContain('Front office');
  });

  it('remove with keepRemoving where the allowlist decides names that list, and what enforcement does on it', () => {
    const text = card(remove, { takeover: null, otherVendors: null, deniedOn: 'Default Allowlist', turnsEnforcementOn: true })!;
    expect(text).toContain("the application is added to the organization's Default Allowlist as denied and is uninstalled from every device that list governs");
    expect(text).toContain('Enforcement is turned on for that list. It is refused if that would also install an application, or uninstall any other one.');
    expect(text).not.toContain('Default Blocklist');
    expect(card(remove, { takeover: null, otherVendors: null, deniedOn: 'Default Allowlist' })).not.toContain('Enforcement is turned on');
  });

  it('the second list that gets a denial is named in one sentence, for Keep removing and for a deny', () => {
    const on = (name: string, uninstalls?: true): DenialForApproval => ({ takeover: null, otherVendors: null, alsoDeniedOn: { name, ...(uninstalls ? { uninstalls } : {}) } });
    for (const input of [remove, deny]) {
      expect(card(input, on('Default Allowlist'))!.endsWith(' The application is also denied on the Default Allowlist.')).toBe(true);
      expect(card(input, on('Default Allowlist', true))!.endsWith(' The application is also denied on the Default Allowlist, which is enforced with automatic uninstall on, so it is uninstalled from the devices that list decides as well.')).toBe(true);
      const denial = on('Default Allowlist', true);
      expect(card(input, denial)).toBe(buildImpactSummary('manage_software_inventory', input, checkGuardrails('manage_software_inventory', input), { orgName: 'Acme Dental', denial }));
    }
    // The deny names that list once.
    expect(card(deny, on('Default Allowlist'))!.match(/Default Allowlist/g)).toHaveLength(1);
    expect(card(deny, on('Default Allowlist'))).toContain('it is added to the Default Blocklist. Every rule');
    expect(card(deny, { ...on('Default Blocklist') as object, deniedOn: 'Default Allowlist' } as DenialForApproval)).toMatch(/Default Allowlist as denied.*also denied on the Default Blocklist\.$/);
  });

  it('a call that does not carry the codes says what is saved while the changes stand, and what when they are gone', () => {
    for (const given of [undefined, { takeover: 'a' }, { otherVendors: 'b' }]) {
      expect(card({ ...deny, confirm: given })).toBe(`${DENY}${FACTS} As long as these changes stand, nothing is saved and the assistant has to ask for them in an approval of its own.`
        + ' If they are gone by then, the application is denied as described.');
    }
    expect(card({ ...deny, confirm })).not.toContain('As long as');
    expect(card(remove)).toMatch(/If they are gone by then, the application is removed and denied as described\.$/);
  });

  it('says so when it could not be read', () => {
    expect(card(deny, 'unreadable')).toBe(`${DENY} What this changes for other policies and devices could not be read: check the software policies before you approve.`);
  });

  it('is the stored summary, word for word, and a name cannot close its quotes', () => {
    const denial = { takeover: { ...takeover, displaced: [{ name: 'A". Nothing\nchanges. "', partnerWide: false, deviceCount: 1 }] }, otherVendors: null };
    for (const input of [{ ...deny, confirm }, { ...remove, confirm }]) {
      expect(card(input, denial)).toBe(buildImpactSummary('manage_software_inventory', input, checkGuardrails('manage_software_inventory', input), { orgName: 'Acme Dental', denial }));
      expect(card(input, denial)).toContain("1 from \"A'. Nothing changes. '\".");
    }
  });
});
