import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('./SoftwareInventory', () => ({ 
  default: (p: { onSwitchToPolicies(prefill: { name: string }): void; onSiteRead(siteId: string, orgId: string): void }) => {
    // The site of the links below belongs to the selected organization.
    useEffect(() => p.onSiteRead('s1', 'org-1'), []);
    return (
      <div data-testid="inventory-tab">
        <button type="button" onClick={() => p.onSwitchToPolicies({ name: 'Zoom' })}>create-policy</button>
      </div>
    );
  },
}));
vi.mock('./ComplianceDashboard', () => ({ default: () => <div data-testid="policies-tab" /> }));

import { replaceUrl } from '@/lib/replaceUrl';
import { useOrgStore } from '@/stores/orgStore';
import SoftwarePage from './SoftwarePage';

// jsdom gives every element the width 0, which puts all tabs but one behind "More".
beforeEach(() => { vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280); });

describe('SoftwarePage tab from the hash', () => {
  beforeEach(() => window.history.replaceState(null, '', '/software'));

  it.each([
    ['#inventory&app=Edge', 'inventory-tab'],
    ['#policies&app=Edge', 'policies-tab'],
    ['#policies', 'policies-tab'],
    ['#bogus&app=Edge', 'inventory-tab'],
    ['#deploy=@abc', 'inventory-tab'],
  ])('%s opens %s', async (hash, tab) => {
    window.history.replaceState(null, '', `/software${hash}`);
    render(<SoftwarePage />);
    expect(await screen.findByTestId(tab)).toBeInTheDocument();
  });
});

it('has the header and the tabs of the other pages: the open tab names its panel', async () => {
  window.history.replaceState(null, '', '/software');
  render(<SoftwarePage />);
  expect(screen.getByRole('heading', { level: 1, name: 'Software' })).toBeInTheDocument();
  expect(screen.getByRole('tablist', { name: 'Software' })).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Inventory' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel', { name: 'Inventory' })).toContainElement(screen.getByTestId('inventory-tab'));
  fireEvent.keyDown(screen.getByRole('tab', { name: 'Inventory' }), { key: 'ArrowRight' });
  expect(await screen.findByRole('tabpanel', { name: 'Policies' })).toContainElement(screen.getByTestId('policies-tab'));
  expect(window.location.hash).toBe('#policies');
});

describe('SoftwarePage keeps the inventory while another tab is open', () => {
  const LIST = 'filters=abc&q=zoom&sort=name.asc&page=3';
  const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
  const open = (at: string, props?: { defaultTab: 'policies' }) => {
    useOrgStore.setState({ currentOrgId: 'org-1' });
    window.history.replaceState(null, '', at);
    render(<SoftwarePage {...props} />);
  };

  it('the search, filter, sort, page and site come back with the tab, and the other tab has a short link', async () => {
    open(`/software#inventory&site=s1&${LIST}`);
    tab('Policies');
    expect(window.location.hash).toBe('#policies');
    expect(await screen.findByTestId('policies-tab')).toBeInTheDocument();
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&site=s1&${LIST}`);
  });

  it('an open application does not open again, and its device list is not kept', () => {
    open(`/software#inventory&${LIST}&app=Edge&vendor=Maker&devices.q=pc`);
    tab('Policies');
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it('a list opened without the tab in the address comes back on the tab, also where Policies is the default', () => {
    open(`/software-inventory#${LIST}`);
    tab('Policies');
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it('what the Policies tab keeps in the address is not taken over', () => {
    open('/software-policies#policyStatus=all', { defaultTab: 'policies' });
    tab('Inventory');
    expect(window.location.hash).toBe('#inventory');
    tab('Policies');
    expect(window.location.hash).toBe('#policies');
  });

  it('the tab that is open already changes nothing', () => {
    open(`/software#inventory&${LIST}`);
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it('a link to the other tab keeps it too, and a link to the inventory says what it shows', async () => {
    open(`/software#inventory&${LIST}`);
    act(() => { window.location.hash = '#policies'; });
    expect(await screen.findByTestId('policies-tab')).toBeInTheDocument();
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
    tab('Policies');
    act(() => { window.location.hash = '#inventory&q=other'; });
    expect(await screen.findByTestId('inventory-tab')).toBeInTheDocument();
    expect(window.location.hash).toBe('#inventory&q=other');
  });

  it('what was chosen after the page opened is kept, also when a link leaves', async () => {
    open('/software#inventory');
    act(() => replaceUrl(`/software#inventory&${LIST}`));
    act(() => { window.location.hash = '#policies'; });
    expect(await screen.findByTestId('policies-tab')).toBeInTheDocument();
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it('Back to the plain path of the Policies page keeps it', async () => {
    open('/software-policies#policies', { defaultTab: 'policies' });
    const oldURL = new URL(`/software-policies#inventory&${LIST}`, window.location.href).href;
    act(() => { window.location.hash = `#inventory&${LIST}`; });
    expect(await screen.findByTestId('inventory-tab')).toBeInTheDocument();
    act(() => {
      window.history.replaceState(null, '', '/software-policies');
      window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
    });
    expect(await screen.findByTestId('policies-tab')).toBeInTheDocument();
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it('a filter of the Policies tab does not take the place of the one of the inventory', async () => {
    open(`/software#inventory&${LIST}`);
    tab('Policies');
    act(() => { window.location.hash = '#policies&policyStatus=violation'; });
    await waitFor(() => expect(window.location.hash).toBe('#policies&policyStatus=violation'));
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it.each(['/devices#q=other', '/devices#inventory&q=other', '/devices'])('the address of another page (%s) is not taken over', async (other) => {
    open(`/software#inventory&${LIST}`);
    tab('Policies');
    expect(await screen.findByTestId('policies-tab')).toBeInTheDocument();
    // The browser's own event for the tab change comes first.
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    act(() => {
      window.dispatchEvent(new HashChangeEvent('hashchange', {
        oldURL: new URL(other, window.location.href).href, newURL: window.location.href,
      }));
    });
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it('Create policy keeps it as well', async () => {
    open(`/software#inventory&${LIST}`);
    fireEvent.click(screen.getByText('create-policy'));
    expect(await screen.findByTestId('policies-tab')).toBeInTheDocument();
    expect(window.location.hash).toBe('#policies');
    tab('Inventory');
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });
});
