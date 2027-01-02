import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';

// The group dialog is exercised in DeviceGroupFormDialog.test.tsx; here it is a
// stand-in that records its props and lets the test save or close it.
const dialogProps = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('../../devices/DeviceGroupFormDialog', () => ({
  DeviceGroupFormDialog: (props: Record<string, unknown>) => {
    dialogProps.current = props;
    return props.open ? <div data-testid="device-group-form-dialog-stub" /> : null;
  },
}));
const capabilities = vi.hoisted(() => ({ canCreatePartnerGroup: true }));
vi.mock('../../devices/partnerGroups', () => ({
  usePartnerGroupCapabilities: () => ({
    canCreatePartnerGroup: capabilities.canCreatePartnerGroup,
    canWritePartnerGroups: capabilities.canCreatePartnerGroup,
  }),
}));
const granted = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

import CreateGroupTarget, { NEW_GROUP_RULE } from './CreateGroupTarget';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHOSEN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GROUP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const button = () => screen.getByTestId('target-picker-create-group');
const props = () => dialogProps.current!;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  dialogProps.current = null;
  capabilities.canCreatePartnerGroup = true;
  granted.clear();
  granted.add('devices:write');
});

describe('CreateGroupTarget', () => {
  it('renders nothing without devices:write', () => {
    granted.clear();
    const { container } = render(
      <CreateGroupTarget owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }} chosenOrg={null} onCreated={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('MSP policy with no organization chosen shows New partner-wide group and opens the dialog with partnerOnly', () => {
    render(<CreateGroupTarget owner={{ kind: 'msp' }} chosenOrg={null} onCreated={vi.fn()} />);
    expect(button()).toHaveTextContent('New partner-wide group');
    expect(screen.queryByTestId('device-group-form-dialog-stub')).toBeNull();
    fireEvent.click(button());
    expect(screen.getByTestId('device-group-form-dialog-stub')).toBeInTheDocument();
    expect(props()).toEqual(expect.objectContaining({ open: true, mode: 'create', partnerOnly: true }));
    expect(props()).not.toHaveProperty('ownerOrgId');
    expect(props()).not.toHaveProperty('organizationOnly');
  });

  it('MSP policy with no organization chosen renders nothing without canCreatePartnerGroup', () => {
    capabilities.canCreatePartnerGroup = false;
    const { container } = render(<CreateGroupTarget owner={{ kind: 'msp' }} chosenOrg={null} onCreated={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("MSP policy with an organization chosen opens organizationOnly with ownerOrgId of that organization, not the switcher's", () => {
    // An org group needs no partner-wide permission.
    capabilities.canCreatePartnerGroup = false;
    render(<CreateGroupTarget owner={{ kind: 'msp' }} chosenOrg={{ id: CHOSEN, name: 'Birch' }} onCreated={vi.fn()} />);
    expect(button()).toHaveTextContent('New group in Birch');
    fireEvent.click(button());
    expect(props()).toEqual(expect.objectContaining({ organizationOnly: true, ownerOrgId: CHOSEN }));
    expect(props()).not.toHaveProperty('partnerOnly');
  });

  it("org policy opens organizationOnly with ownerOrgId of the policy's organization", () => {
    capabilities.canCreatePartnerGroup = false;
    render(<CreateGroupTarget owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }} chosenOrg={null} onCreated={vi.fn()} />);
    expect(button()).toHaveTextContent('New group in Acme');
    fireEvent.click(button());
    expect(props()).toEqual(expect.objectContaining({ organizationOnly: true, ownerOrgId: ORG }));
  });

  it('passes NEW_GROUP_RULE as initialFilter', () => {
    render(<CreateGroupTarget owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }} chosenOrg={null} onCreated={vi.fn()} />);
    fireEvent.click(button());
    expect(props().initialFilter).toEqual(NEW_GROUP_RULE);
    expect(NEW_GROUP_RULE).toEqual({
      operator: 'AND',
      conditions: [{ field: 'hostname', operator: 'contains', value: '' }],
    });
  });

  it("onSaved calls onCreated with the group's id and name and closes the dialog", () => {
    const onCreated = vi.fn();
    render(<CreateGroupTarget owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }} chosenOrg={null} onCreated={onCreated} />);
    fireEvent.click(button());
    const onSaved = props().onSaved as (group: Record<string, unknown>) => void;
    fireEvent.click(button()); // a second click while open changes nothing
    expect(onCreated).not.toHaveBeenCalled();
    act(() => onSaved({ id: GROUP, name: 'Front desk', type: 'dynamic', ownerScope: 'organization', deviceCount: 0 }));
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith({ id: GROUP, name: 'Front desk' });
    expect(screen.queryByTestId('device-group-form-dialog-stub')).toBeNull();
  });

  it('onClose closes without calling onCreated', () => {
    const onCreated = vi.fn();
    render(<CreateGroupTarget owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }} chosenOrg={null} onCreated={onCreated} />);
    fireEvent.click(button());
    act(() => (props().onClose as () => void)());
    expect(screen.queryByTestId('device-group-form-dialog-stub')).toBeNull();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('the button is disabled while disabled', () => {
    render(<CreateGroupTarget owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }} chosenOrg={null} onCreated={vi.fn()} disabled />);
    expect(button()).toBeDisabled();
    fireEvent.click(button());
    expect(screen.queryByTestId('device-group-form-dialog-stub')).toBeNull();
  });

  it('shows the saved-under-Devices-Groups note beside the button', () => {
    render(<CreateGroupTarget owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }} chosenOrg={null} onCreated={vi.fn()} />);
    expect(screen.getByTestId('target-picker-create-group-note')).toHaveTextContent(
      'The group is saved under Devices > Groups, even if you do not apply it here.',
    );
  });
});
