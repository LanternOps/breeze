import { describe, expect, it } from 'vitest';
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
