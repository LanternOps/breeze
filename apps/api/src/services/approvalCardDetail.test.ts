import { describe, expect, it } from 'vitest';
import { buildImpactSummary } from './actionIntents/intentService';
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
