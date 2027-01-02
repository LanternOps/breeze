import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryProfileList, { type DiscoveryProfile } from './DiscoveryProfileList';
import { useOrgStore } from '../../stores/orgStore';
import { rowAction, tableRows } from './rowActionsTestKit';

// The responsive table renders both a desktop <table> and a mobile card list in
// the DOM at once (the sm: breakpoint is CSS-only, invisible to jsdom), so every
// row's text/labels appear twice. Scope assertions to the desktop surface.
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

const profiles: DiscoveryProfile[] = [
  { id: 'profile-1', name: 'HQ sweep', subnets: ['10.0.0.0/24'], methods: ['icmp'], schedule: 'Manual', status: 'draft' },
  { id: 'profile-2', name: 'Branch sweep', subnets: ['10.1.0.0/24', '192.168.7.0/24'], methods: ['arp'], schedule: 'Every 2 hours', status: 'active' },
];
const shown = () => tableRows().map((tr) => profiles.find(({ name }) => tr.textContent?.includes(name))?.id);
const search = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Search by name or subnet' }), { target: { value: text } });

beforeEach(() => window.history.replaceState(null, '', '/discovery#profiles'));

describe('DiscoveryProfileList', () => {
  it('turns off only the Run button of the running profile', () => {
    render(<DiscoveryProfileList profiles={profiles} runningProfileId="profile-1" onRun={vi.fn()} />);
    expect(desktop().getByLabelText('Running HQ sweep')).toHaveAttribute('aria-disabled', 'true');
    expect(desktop().getByLabelText('Run Branch sweep')).not.toHaveAttribute('aria-disabled');
  });

  it('passes the selected profile when Run is clicked, and nothing while it runs', async () => {
    const onRun = vi.fn();
    const { rerender } = render(<DiscoveryProfileList profiles={profiles} onRun={onRun} />);
    fireEvent.click(desktop().getByLabelText('Run HQ sweep'));
    await waitFor(() => expect(onRun).toHaveBeenCalledWith(profiles[0]));
    rerender(<DiscoveryProfileList profiles={profiles} runningProfileId="profile-1" onRun={onRun} />);
    fireEvent.click(desktop().getByLabelText('Running HQ sweep'));
    await Promise.resolve();
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it('finds a profile by its name and by its network, and keeps the search in the address', async () => {
    render(<DiscoveryProfileList profiles={profiles} />);
    expect(shown()).toEqual(['profile-1', 'profile-2']);
    search('branch');
    await waitFor(() => expect(shown()).toEqual(['profile-2']));
    search('10.0.0');
    await waitFor(() => expect(shown()).toEqual(['profile-1']));
    expect(window.location.hash).toBe('#profiles&profiles.q=10.0.0');
    search('printer');
    expect(await screen.findByText('No discovery profiles match')).toBeInTheDocument();
  });

  it('sorts by name, and keeps the order in the address', async () => {
    render(<DiscoveryProfileList profiles={profiles} />);
    fireEvent.click(desktop().getByRole('button', { name: 'Sort by Profile' }));
    await waitFor(() => expect(shown()).toEqual(['profile-2', 'profile-1']));
    expect(window.location.hash).toContain('profiles.sort=profile');
  });

  it('a profile that a link asks for is found next to a search of another list', () => {
    window.history.replaceState(null, '', '/discovery#profiles&profiles.profile=profile-2&jobs.q=HQ');
    render(<DiscoveryProfileList profiles={profiles} />);
    expect(shown()).toEqual(['profile-2']);
  });

  it('keeps the rows and says what failed when an action is refused', () => {
    render(<DiscoveryProfileList profiles={profiles} error="Scan queue is full" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Scan queue is full');
    expect(shown()).toHaveLength(2);
  });

  it('says that the rows may be old when they could not be read again, apart from a refused action', () => {
    const onRetry = vi.fn();
    render(<DiscoveryProfileList profiles={profiles} readError="Failed to fetch" error="Scan queue is full" onRetry={onRetry} />);
    expect(screen.getByTestId('discovery-profiles-stale')).toHaveTextContent('could not be refreshed');
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(shown()).toHaveLength(2);
    fireEvent.click(screen.getByTestId('discovery-profiles-stale-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('a list read again keeps its rows, its search and the open menu', () => {
    window.history.replaceState(null, '', '/discovery#profiles&profiles.q=HQ');
    const { rerender } = render(<DiscoveryProfileList profiles={profiles} onEdit={vi.fn()} />);
    rowAction('Edit profile');
    rerender(<DiscoveryProfileList profiles={[...profiles]} loading onEdit={vi.fn()} />);
    expect(shown()).toEqual(['profile-1']);
    expect(screen.getByRole('menuitem', { name: 'Edit profile' })).toBeInTheDocument();
  });
});

it('two profiles of the same name say which site they scan', () => {
  useOrgStore.setState({ sites: [{ id: 's-1', name: 'Main office' }, { id: 's-2', name: 'Warehouse' }] as never });
  render(<DiscoveryProfileList profiles={[{ ...profiles[0]!, siteId: 's-1' }, { ...profiles[0]!, id: 'profile-3', siteId: 's-2' }, { ...profiles[0]!, id: 'profile-4', siteId: 's-gone' }]} />);
  const [first, second, third] = tableRows();
  expect(first).toHaveTextContent('Main office');
  expect(second).toHaveTextContent('Warehouse');
  expect(third).not.toHaveTextContent(/Main office|Warehouse/);
});
