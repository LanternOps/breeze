import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';

// A Peripheral Control policy assigned to a group the device is a member of
// but does not run in (it waits for admission, was dismissed, or the group is
// refused) applies only to the device classes where it is at least as strict
// (#14069). The tab names that policy beside the winner, says whether it
// applies in full after admission, and lists the device's rule per class.

const m = vi.hoisted(() => ({ body: {} as unknown }));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' as const }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
 
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => m.body })),
}));

const WINNER = {
  featureType: 'peripheral_control',
  featurePolicyId: 'pp-org-allow',
  sourceLevel: 'organization',
  sourceTargetId: 'org-1',
  sourcePolicyId: 'pol-org',
  sourcePolicyName: 'Org peripherals',
  sourcePriority: 0,
  inlineSettings: null,
};
const DEFAULTS = {
  ...WINNER,
  featurePolicyId: null,
  sourceLevel: 'default',
  sourceTargetId: 'breeze-defaults',
  sourcePolicyId: 'breeze-defaults',
  sourcePolicyName: 'Breeze Defaults',
};
const CHAIN = [
  { level: 'organization', targetId: 'org-1', policyId: 'pol-org', policyName: 'Org peripherals', priority: 0, featureTypes: ['peripheral_control'] },
];
const RESTRICTION = {
  featureType: 'peripheral_control',
  sourcePolicyId: 'pol-front-desk',
  sourcePolicyName: 'Front desk lock-down',
  sourceLevel: 'device_group',
  sourceTargetId: 'grp-1',
  sourceTargetName: 'Front desk',
  appliedSettings: {},
};
const CLASSES = [
  { deviceClass: 'all_usb', policyId: 'pp-group', policyName: 'Front desk USB', action: 'block', fromRestriction: true },
  { deviceClass: 'storage', policyId: 'pp-org-allow', policyName: 'Allow storage', action: 'allow', fromRestriction: false },
];

describe('DeviceEffectiveConfigTab peripheral control restriction (#14069)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists the classes directly under their heading, with the admission and no-rule notes after the list', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: { peripheral_control: WINNER },
      inheritanceChain: CHAIN,
      restrictions: { peripheral_control: { ...RESTRICTION, appliesAfterAdmission: true, peripheralClasses: CLASSES, peripheralClassesUnreadable: true } },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-peripheral_control');
    const heading = Array.from(notice.querySelectorAll('p')).find((p) => p.textContent?.includes("The device's rule per class"))!;
    const list = notice.querySelector('ul')!;
    const after = within(notice).getByTestId('effective-config-restriction-peripheral_control-after-admission');
    const unreadable = within(notice).getByTestId('effective-config-restriction-peripheral_control-unreadable');
    expect(heading.nextElementSibling).toBe(list);
    expect(list.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.compareDocumentPosition(unreadable) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('inside the winning card: names the group\'s policy, says it applies after admission, and lists the rule per class', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: { peripheral_control: WINNER },
      inheritanceChain: CHAIN,
      restrictions: { peripheral_control: { ...RESTRICTION, appliesAfterAdmission: true, peripheralClasses: CLASSES } },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-peripheral_control');
    // The winner is the organization's policy, and the notice sits in its card.
    const card = notice.parentElement!;
    expect(within(card).getByTestId('effective-config-winner-level')).toHaveTextContent('Organization');
    expect(card).toHaveTextContent('From: Org peripherals');
    expect(notice).toHaveTextContent('Peripheral Control is restricted by');
    expect(notice).toHaveTextContent('Front desk lock-down');
    expect(notice).toHaveTextContent('Front desk');
    expect(notice).toHaveTextContent('has not been admitted to this group');
    expect(within(notice).getByTestId('effective-config-restriction-peripheral_control-after-admission')).toHaveTextContent('applies in full');
    const usb = within(notice).getByTestId('effective-config-restriction-peripheral_control-all_usb');
    expect(usb).toHaveTextContent('All USB: Block, from Front desk USB');
    expect(usb).toHaveTextContent('stricter, so the group\'s policy applies');
    const storage = within(notice).getByTestId('effective-config-restriction-peripheral_control-storage');
    expect(storage).toHaveTextContent('Storage: Allow, from Allow storage');
    expect(storage).not.toHaveTextContent('group\'s policy applies');
  });

  it('with only Breeze Defaults as winner: the notice is shown above the cards', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: { peripheral_control: DEFAULTS },
      inheritanceChain: [],
      restrictions: { peripheral_control: { ...RESTRICTION, peripheralClasses: [CLASSES[0]] } },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-peripheral_control');
    // A refused group: no admission to wait for.
    expect(notice).toHaveTextContent('not used to run anything');
    expect(within(notice).queryByTestId('effective-config-restriction-peripheral_control-after-admission')).toBeNull();
    expect(within(notice).getByTestId('effective-config-restriction-peripheral_control-all_usb')).toHaveTextContent('All USB: Block');
  });

  it('says when no device class has a rule', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: { peripheral_control: WINNER },
      inheritanceChain: CHAIN,
      restrictions: { peripheral_control: { ...RESTRICTION, peripheralClasses: [] } },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-peripheral_control');
    expect(within(notice).getByTestId('effective-config-restriction-peripheral_control-none')).toHaveTextContent('peripherals are allowed');
  });

  it('says when the rule per class could not be read', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: { peripheral_control: WINNER },
      inheritanceChain: CHAIN,
      restrictions: { peripheral_control: { ...RESTRICTION, peripheralClassesUnreadable: true } },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-peripheral_control');
    expect(within(notice).getByTestId('effective-config-restriction-peripheral_control-unreadable')).toHaveTextContent('could not be read');
  });

  it('a remote-access restriction from a group the device waits in says it applies in full after admission', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: {},
      inheritanceChain: [],
      restrictions: {
        remote_access: { ...RESTRICTION, featureType: 'remote_access', appliesAfterAdmission: true, appliedSettings: { webrtcDesktop: false } },
      },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-remote_access');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-after-admission')).toHaveTextContent('applies in full');
  });
});
