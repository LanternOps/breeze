import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrgStore } from '../../../stores/orgStore';
import { useOpensRecords } from '../../../hooks/useOpensRecords';
import { DeviceCell } from './DeviceCell';
import type { ObjectAction } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../hooks/useOpensRecords', () => ({ useOpensRecords: vi.fn() }));

interface Ref {
  id: string;
  status: string;
}
const ref: Ref = { id: 'dev-1', status: 'online' };
const device = { id: 'dev-1', name: 'HOST-1', status: 'online', orgId: 'org-1', orgName: 'Org one' };

function action(id: string, extra: Partial<ObjectAction<Ref, unknown>> = {}): ObjectAction<Ref, unknown> {
  return { id, label: id, appliesTo: () => true, run: vi.fn().mockResolvedValue(undefined), surfaces: ['row'], ...extra };
}

function setScope(scope: 'all' | 'org') {
  useOrgStore.setState(
    scope === 'all'
      ? ({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never)
      : ({ currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [] } as never),
  );
}

beforeEach(() => {
  setScope('all');
  vi.mocked(useOpensRecords).mockReturnValue({ org: true, site: true });
});

describe('DeviceCell', () => {
  it('names the device with a link to its record', () => {
    render(<DeviceCell device={device} />);
    const link = screen.getByRole('link', { name: 'HOST-1' });
    expect(link).toHaveAttribute('href', '/devices/dev-1');
  });

  it('shows the status as a dot with a text label for assistive tech', () => {
    render(<DeviceCell device={device} />);
    const dot = screen.getByTestId('device-cell-status-dev-1');
    expect(dot).toHaveAttribute('data-status', 'online');
    expect(dot).toHaveTextContent('Online');
  });

  it('draws no dot when the row has no status', () => {
    render(<DeviceCell device={{ ...device, status: undefined }} />);
    expect(screen.queryByTestId('device-cell-status-dev-1')).toBeNull();
  });

  it('links the organization in the all-organizations view', () => {
    render(<DeviceCell device={device} />);
    expect(screen.getByRole('link', { name: 'Org one' })).toHaveAttribute('href', '/organizations/org-1');
  });

  it('names the organization as text to a person who may open the device only', () => {
    vi.mocked(useOpensRecords).mockReturnValue({ org: false, site: true });
    render(<DeviceCell device={device} />);
    expect(screen.getByText('Org one')).toBeInTheDocument();
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['HOST-1']);
  });

  it('leaves the organization out when one organization is selected', () => {
    setScope('org');
    render(<DeviceCell device={device} />);
    expect(screen.queryByText('Org one')).toBeNull();
  });

  it('leaves the organization out when the row carries none', () => {
    render(<DeviceCell device={{ ...device, orgName: undefined }} />);
    expect(screen.queryByRole('link', { name: 'Org one' })).toBeNull();
  });

  it('shows the hostname as a second line when the name shown is the display name', () => {
    render(<DeviceCell device={{ ...device, name: 'Front desk', hostname: 'HOST-1' }} />);
    expect(screen.getByRole('link', { name: 'Front desk' })).toBeInTheDocument();
    const second = screen.getByText('HOST-1');
    expect(second).toHaveAttribute('title', 'HOST-1');
    expect(second).toHaveClass('block', 'truncate', 'text-xs', 'text-muted-foreground');
  });

  it.each([
    ['equal to the name', 'HOST-1'],
    ['equal to the name but for spaces', ' HOST-1 '],
    ['blank', '   '],
    ['empty', ''],
    ['null', null],
    ['absent', undefined],
  ])('draws no second line when the hostname is %s', (_case, hostname) => {
    const { container } = render(<DeviceCell device={{ ...device, status: undefined, hostname }} showOrg={false} />);
    expect(container).toHaveTextContent(/^HOST-1$/);
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('puts the hostname above the organization', () => {
    render(<DeviceCell device={{ ...device, name: 'Front desk', hostname: 'HOST-1' }} />);
    const second = screen.getByText('HOST-1');
    const org = screen.getByRole('link', { name: 'Org one' });
    expect(second.compareDocumentPosition(org) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const name = screen.getByRole('link', { name: 'Front desk' });
    expect(name.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders the registry row actions in the same menu as a list row', async () => {
    const user = userEvent.setup();
    const run = vi.fn().mockResolvedValue(undefined);
    render(
      <DeviceCell
        device={device}
        rowActions={{ row: ref, actions: [action('reboot', { run, permission: 'devices:execute' }), action('compare', { surfaces: ['bulk'] })], permits: () => true }}
      />,
    );
    const trigger = screen.getByTestId('device-cell-menu-dev-1');
    expect(trigger).toHaveAccessibleName('Actions for HOST-1');
    await user.click(trigger);
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['reboot']);
    await user.click(screen.getByRole('menuitem', { name: 'reboot' }));
    expect(run).toHaveBeenCalledWith({ mode: 'ids', ids: ['dev-1'], facts: [] }, [ref]);
  });

  it('renders no menu when no action is left for the viewer', () => {
    render(<DeviceCell device={device} rowActions={{ row: ref, actions: [action('reboot', { permission: 'devices:execute' })], permits: () => false }} />);
    expect(screen.queryByTestId('device-cell-menu-dev-1')).toBeNull();
  });

  // #14905: a stopped click never reached the page's router, and the whole page loaded anew.
  it('a click on the menu reaches the document, and the row can tell it from its own', async () => {
    const user = userEvent.setup();
    const openRecord = vi.fn();
    const onDocument = vi.fn();
    document.addEventListener('click', onDocument);
    render(
      <div onClick={(e) => { if (!(e.target as Element).closest('[data-row-menu], [role="menu"]')) openRecord(); }}>
        <span>elsewhere</span>
        <DeviceCell device={device} rowActions={{ row: ref, actions: [action('reboot')], permits: () => true }} />
      </div>,
    );
    await user.click(screen.getByTestId('device-cell-menu-dev-1'));
    await user.click(screen.getByTestId('device-cell-action-reboot-dev-1'));
    document.removeEventListener('click', onDocument);
    expect(onDocument).toHaveBeenCalledTimes(2);
    expect(openRecord).not.toHaveBeenCalled();
    await user.click(screen.getByText('elsewhere'));
    expect(openRecord).toHaveBeenCalledTimes(1);
  });
});
