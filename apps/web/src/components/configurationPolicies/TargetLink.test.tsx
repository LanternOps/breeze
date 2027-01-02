import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useOrgStore } from '@/stores/orgStore';
import { groupReference } from '../devices/deviceGroupMenuData';
import { devicesListHref } from '../devices/list/devicesHref';
import { TargetLink } from './TargetLink';

const sees = (...ids: string[]) => useOrgStore.setState({ organizations: ids.map((id) => ({ id, name: id })) as never });
const devicesOf = (orgId: string | null) => devicesListHref({ orgId, cls: 'agent', filter: groupReference('g-1') });
const group = (orgId: string | null | undefined) => render(<TargetLink level="device_group" id="g-1" name="Laptops" orgId={orgId} />);

describe('the link of a device group', () => {
  beforeEach(() => sees('org-a', 'org-b'));
  afterEach(() => { useOrgStore.setState({ organizations: [] }); window.history.replaceState(null, '', '/'); });

  it('opens the Devices list in the organization of the group, whichever the header has', () => {
    useOrgStore.setState({ currentOrgId: 'org-a' });
    group('org-b');
    const href = screen.getByRole('link', { name: 'Laptops' }).getAttribute('href');
    expect(href).toBe(devicesOf('org-b'));
    expect(href).toContain('org-b');
  });

  it('names no organization for a group of all organizations', () => {
    group(null);
    expect(screen.getByRole('link', { name: 'Laptops' })).toHaveAttribute('href', devicesOf(null));
  });

  it('is only a name while its organization is not known and the person sees several', () => {
    group(undefined);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Laptops')).toBeInTheDocument();
  });

  it('has the whole name as its title while the name is cut', () => {
    group('org-b');
    const text = screen.getByText('Laptops');
    Object.defineProperty(text, 'scrollWidth', { configurable: true, value: 200 });
    Object.defineProperty(text, 'clientWidth', { configurable: true, value: 90 });
    fireEvent.pointerEnter(text);
    expect(screen.getByTitle('Laptops')).toBe(text);
    expect(screen.getByRole('link')).not.toHaveAccessibleDescription();
  });

  it('opens in the one organization the person sees', () => {
    sees('org-a');
    group(undefined);
    expect(screen.getByRole('link', { name: 'Laptops' })).toHaveAttribute('href', devicesOf('org-a'));
  });

  it('pressed on the Devices list itself, it changes the list and not only the address', () => {
    window.history.replaceState(null, '', '/devices');
    group('org-b');
    const link = screen.getByRole('link', { name: 'Laptops' });
    const click = createEvent.click(link, { button: 0 });
    fireEvent(link, click);
    // Taken over: only a set `location.hash` tells the list, the router's own move does not.
    expect(click.defaultPrevented).toBe(true);
    expect(`/devices${window.location.hash}`).toBe(devicesOf('org-b'));
  });
});
