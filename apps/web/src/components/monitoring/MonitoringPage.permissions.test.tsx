/** "Add network asset" asks for devices:write, as POST /devices/network does. */
import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('./MonitoringAssetsDashboard', () => ({ default: () => <div>Assets tab</div> }));
vi.mock('../monitors/NetworkMonitorList', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateList', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateEditor', () => ({ default: () => null }));
vi.mock('../devices/AddNetworkAssetModal', () => ({ default: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="add-form" /> : null) }));

import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import MonitoringPage from './MonitoringPage';

const signIn = (permissions: readonly string[] | undefined) => useAuthStore.setState({
  user: { id: 'u1', permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
});
const open = (hash = '') => {
  window.history.replaceState(null, '', `/monitoring${hash}`);
  render(<MonitoringPage />);
};
const button = () => screen.getByTestId('monitoring-page-add-network-asset');
const REASON = 'Adding a network asset needs the permission to edit devices.';

beforeEach(() => {
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
});

describe('Add network asset', () => {
  it('opens the form for a person with devices:write', () => {
    signIn(['devices:read', 'devices:write']);
    open();
    expect(button()).not.toHaveAttribute('aria-disabled');
    expect(button()).not.toHaveAccessibleDescription();
    fireEvent.click(button());
    expect(screen.getByTestId('add-form')).toBeInTheDocument();
  });

  it.each([
    ['one organization', { currentOrgId: 'org-1', allOrgs: false }],
    ['all organizations', { currentOrgId: null, allOrgs: true }],
  ])('stays visible for a reader of %s, off, with the reason, and opens nothing', (_scope, state) => {
    useOrgStore.setState(state as never);
    signIn(['devices:read']);
    open();
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAccessibleDescription(REASON);
    fireEvent.click(button());
    expect(window.location.hash).toBe('');
    expect(screen.queryByTestId('add-form')).toBeNull();
  });

  it('its address says to a reader why there is no form, above the list', () => {
    signIn(['devices:read']);
    open('#add-network-asset');
    expect(screen.queryByTestId('add-form')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(REASON);
    expect(screen.getByText('Assets tab')).toBeInTheDocument();
  });

  it('while the permissions are on their way nothing is refused and no form opens', () => {
    signIn(undefined);
    open('#add-network-asset');
    expect(screen.queryByTestId('add-form')).toBeNull();
    expect(button()).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByText(REASON)).toBeNull();
    act(() => signIn(['devices:write']));
    expect(screen.getByTestId('add-form')).toBeInTheDocument();
  });
});
