import { describe, expect, it } from 'vitest';

import { MAX_LINK_GROUP_ADD_PER_REQUEST, planLinkSelection, type LinkSelectionDevice } from './linkGroupSelection';

const dev = (id: string, extra: Partial<LinkSelectionDevice> = {}): LinkSelectionDevice => ({
  id,
  hostname: `${id}-host`,
  displayName: null,
  linkGroupId: null,
  linkGroupRole: null,
  ...extra,
});

describe('planLinkSelection (#13493)', () => {
  it('creates a new group when nothing in the selection is linked', () => {
    expect(planLinkSelection([dev('a'), dev('b')], 'vm_host')).toEqual({ action: 'create' });
    expect(planLinkSelection([dev('a'), dev('b')], 'multiboot')).toEqual({ action: 'create' });
  });

  it('adds the unlinked devices to the one vm_host group the host already belongs to', () => {
    const plan = planLinkSelection(
      [dev('host', { linkGroupId: 'g-vm', linkGroupRole: 'host' }), dev('new-vm'), dev('new-vm-2')],
      'vm_host',
    );
    expect(plan).toEqual({ action: 'add', groupId: 'g-vm', addDeviceIds: ['new-vm', 'new-vm-2'] });
  });

  it('adds to the vm_host group when the selection carries an existing guest instead of the host', () => {
    const plan = planLinkSelection(
      [dev('guest', { linkGroupId: 'g-vm', linkGroupRole: 'guest' }), dev('new-vm')],
      'vm_host',
    );
    expect(plan).toEqual({ action: 'add', groupId: 'g-vm', addDeviceIds: ['new-vm'] });
  });

  it('adds the unlinked devices to an existing multiboot group', () => {
    const plan = planLinkSelection(
      [dev('a', { linkGroupId: 'g-mb' }), dev('b', { linkGroupId: 'g-mb' }), dev('c')],
      'multiboot',
    );
    expect(plan).toEqual({ action: 'add', groupId: 'g-mb', addDeviceIds: ['c'] });
  });

  it('refuses a selection spanning two groups and names the linked devices, not their ids', () => {
    const plan = planLinkSelection(
      [
        dev('a', { linkGroupId: 'g1', linkGroupRole: 'host', displayName: 'Hyper-V 1' }),
        dev('b', { linkGroupId: 'g2', linkGroupRole: 'host', hostname: 'hv-two' }),
        dev('c'),
      ],
      'vm_host',
    );
    expect(plan).toEqual({ action: 'error', code: 'spans_groups', names: ['Hyper-V 1', 'hv-two'] });
  });

  it('refuses a vm_host link onto a multiboot group (and the reverse) by name', () => {
    expect(planLinkSelection([dev('a', { linkGroupId: 'g-mb' }), dev('b')], 'vm_host')).toEqual({
      action: 'error',
      code: 'kind_mismatch',
      names: ['a-host'],
    });
    expect(
      planLinkSelection([dev('h', { linkGroupId: 'g-vm', linkGroupRole: 'host' }), dev('b')], 'multiboot'),
    ).toEqual({ action: 'error', code: 'kind_mismatch', names: ['h-host'] });
  });

  it('reports nothing to add when every selected device is already in the group', () => {
    expect(
      planLinkSelection(
        [dev('h', { linkGroupId: 'g-vm', linkGroupRole: 'host' }), dev('g', { linkGroupId: 'g-vm', linkGroupRole: 'guest' })],
        'vm_host',
      ),
    ).toEqual({ action: 'error', code: 'nothing_to_add', names: [] });
  });

  it('refuses more additions than one PATCH accepts', () => {
    const extra = Array.from({ length: MAX_LINK_GROUP_ADD_PER_REQUEST + 1 }, (_, i) => dev(`n${i}`));
    expect(
      planLinkSelection([dev('h', { linkGroupId: 'g-vm', linkGroupRole: 'host' }), ...extra], 'vm_host'),
    ).toEqual({ action: 'error', code: 'too_many', names: [] });
  });
});
