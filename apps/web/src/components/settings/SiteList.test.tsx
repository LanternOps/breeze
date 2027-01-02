import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SiteList, { type Site } from './SiteList';

const site = (n: number): Site => ({ id: `s${n}`, name: `Site ${n}`, timezone: 'UTC', deviceCount: n });
const row = (id: string) => screen.getByTestId(`sites-list-table-row-${id}`);
const rowIds = () =>
  screen
    .queryAllByTestId(/^sites-list-table-row-/)
    .map((el) => el.getAttribute('data-testid')!.replace('sites-list-table-row-', ''));
const search = (value: string) => {
  const box = screen.getByTestId('sites-list-search');
  fireEvent.change(box, { target: { value } });
  fireEvent.keyDown(box, { key: 'Enter' });
};
const list = (props: Partial<Parameters<typeof SiteList>[0]> & { sites: Site[] }) => (
  <SiteList listId="test.sites" {...props} />
);

describe('SiteList', () => {
  beforeEach(() => {
    window.location.hash = '';
    window.localStorage.clear();
  });

  it('keeps its h2 heading and Add; without onAddSite there is no Add button', () => {
    const { rerender } = render(list({ sites: [site(1)], onAddSite: vi.fn() }));
    expect(screen.getByRole('heading', { level: 2, name: 'Sites' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add site' })).toBeInTheDocument();
    rerender(list({ sites: [site(1)] }));
    expect(screen.queryByRole('button', { name: 'Add site' })).toBeNull();
  });

  it('a long name of a customer is cut in the table and leaves the address its room', () => {
    const orgName = 'Association of Independent Municipal Waterworks, Northern Region';
    render(list({ sites: [{ ...site(1), orgId: 'o1', orgName, address: { line1: '15 Example Street', city: 'Example' } }], showOrgColumn: true, linkOrg: true }));
    const name = within(row('s1')).getByTitle(orgName);
    expect(name).toHaveClass('truncate', 'sm:max-w-[min(20rem,25vw)]');
    expect(within(name).getByRole('link', { name: orgName })).toBeInTheDocument();
    expect(within(row('s1')).getByText(/15 Example Street/)).toHaveClass('sm:min-w-44');
  });

  describe('search', () => {
    const SITES: Site[] = [
      {
        ...site(1),
        name: 'Harbour',
        orgName: 'Alpha Co',
        address: { line1: '12 Quay Rd', line2: 'Unit 4', city: 'Halifax', state: 'NS', postalCode: 'B3H 1A1', country: 'CA' },
        contact: { name: 'Pat Lee', email: 'pat@alpha.test', phone: '+1 902 555 0100' },
      },
      { ...site(2), name: 'Depot', orgName: 'Bravo Ltd', address: { line1: { nested: true }, state: 7 } },
    ];

    it.each([
      ['the name', 'harb'],
      ['the street', 'quay'],
      ['the second address line', 'unit 4'],
      ['the postal code', 'b3h'],
      ['the city', 'HALIFAX'],
      ['the name of the contact', 'pat lee'],
      ['the e-mail of the contact', 'pat@alpha'],
      ['the phone as written', '902 555'],
      ['the phone without spaces', '9025550100'],
      ['the phone with other separators', '(902) 555-0100'],
    ])('finds a site by %s, also with only two sites', (_what, text) => {
      render(list({ sites: SITES }));
      search(text);
      expect(rowIds()).toEqual(['s1']);
    });

    it('finds the organization only where the list shows it', () => {
      const { rerender } = render(list({ sites: SITES, showOrgColumn: true }));
      search('bravo');
      expect(rowIds()).toEqual(['s2']);
      rerender(list({ sites: SITES }));
      expect(rowIds()).toEqual([]);
    });

    it('is in the address with the sorting, and an address opens with both', () => {
      const first = render(list({ sites: [site(1), site(2), { ...site(3), name: 'Depot' }] }));
      search('site');
      fireEvent.click(screen.getByTestId('sites-list-table-sort-devices'));
      fireEvent.click(screen.getByTestId('sites-list-table-sort-devices'));
      expect(rowIds()).toEqual(['s2', 's1']);
      const link = window.location.hash;
      expect(link).toContain('q=site');
      first.unmount();
      window.localStorage.clear();
      window.location.hash = link;
      render(list({ sites: [site(1), site(2), { ...site(3), name: 'Depot' }] }));
      expect(screen.getByTestId('sites-list-search')).toHaveValue('site');
      expect(rowIds()).toEqual(['s2', 's1']);
    });

    it('inside a record its keys have the prefix, and the open tab stays in the address', () => {
      window.location.hash = '#sites';
      render(list({ sites: [site(1), site(2)], hashPrefix: 'sites' }));
      search('site 2');
      expect(window.location.hash).toMatch(/^#sites&.*sites\.q=/);
    });

    it('without a match says so and offers Clear, not "no sites yet"', () => {
      render(list({ sites: [site(1)], emptyMessage: 'No sites yet' }));
      search('zzz');
      expect(screen.queryByText('No sites yet')).toBeNull();
      expect(screen.getByTestId('sites-list-state-no-match')).toHaveTextContent('No sites match');
      fireEvent.click(screen.getByTestId('sites-list-state-clear-filters'));
      expect(screen.getByTestId('sites-list-search')).toHaveValue('');
      expect(rowIds()).toEqual(['s1']);
    });
  });

  it('pages a long list and lets the person choose its columns', () => {
    render(list({ sites: Array.from({ length: 60 }, (_, i) => site(i + 1)) }));
    expect(rowIds().length).toBeLessThan(60);
    expect(screen.getByRole('navigation', { name: 'Pagination' })).toHaveTextContent(/of 60/);
    expect(screen.getByRole('button', { name: /Columns/ })).toBeInTheDocument();
  });

  it('"Open" on the row opens the site; the name is a real link (#9022)', () => {
    render(list({ sites: [site(1)], editHref: () => '/edit', onDelete: vi.fn() }));
    const open = within(row('s1')).getByTestId('sites-list-inline-open-s1');
    expect(open).toHaveTextContent('Open');
    expect(open).toHaveAttribute('href', '/sites/s1');
    expect(within(row('s1')).getByRole('link', { name: 'Site 1' })).toHaveAttribute('href', '/sites/s1');
  });

  it('Edit and Delete are in the menu of the row, Delete destructive (#9022)', async () => {
    const onDelete = vi.fn();
    render(list({ sites: [site(1), site(2)], editHref: ({ id }) => `/sites/${id}#details`, onDelete }));
    const menu = within(row('s2')).getByRole('button', { name: /Site 2/ });
    fireEvent.click(menu);
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveAttribute('href', '/sites/s2#details');
    const del = screen.getByRole('menuitem', { name: 'Delete' });
    expect(del.className).toContain('text-destructive');
    fireEvent.click(del);
    await vi.waitFor(() => expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 's2' })));
  });

  it('turns Delete off for a site that still has removed devices, and says why', () => {
    const onDelete = vi.fn();
    render(list({ sites: [{ ...site(1), deviceCount: 0, removedDeviceCount: 2 }], onDelete }));
    fireEvent.click(within(row('s1')).getByRole('button', { name: /Site 1/ }));
    const item = screen.getByRole('menuitem', { name: /Delete/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('2 removed devices still belong to this site. Delete them permanently first.');
    fireEvent.click(item);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('shows the number of removed devices next to the others, as a link when the caller has one', () => {
    const sites = [{ ...site(1), removedDeviceCount: 2 }, { ...site(2), removedDeviceCount: 0 }, { ...site(3), removedDeviceCount: 1 }];
    render(list({ sites, removedDevicesHref: (s) => (s.id === 's1' ? '/devices#removed=1' : null) }));
    expect(within(row('s1')).getByRole('link', { name: '2 removed, view removed devices at Site 1' })).toHaveAttribute('href', '/devices#removed=1');
    expect(row('s2')).not.toHaveTextContent('removed');
    expect(within(row('s3')).getByText('1 removed').closest('a')).toBeNull();
  });

  it('shows the address as line1 · city, state and the contact with a tel: link', () => {
    render(
      list({
        sites: [
          {
            ...site(1),
            address: { line1: '12 Harbour Rd', line2: 'Unit 4', city: 'Halifax', state: 'NS', postalCode: 'B3H 1A1', country: 'CA' },
            contact: { name: 'Pat Lee', phone: '+1 902 555 0100' },
          },
        ],
      }),
    );
    expect(row('s1')).toHaveTextContent('12 Harbour Rd · Halifax, NS');
    expect(row('s1')).toHaveTextContent('Pat Lee');
    expect(within(row('s1')).getByRole('link', { name: '+1 902 555 0100' })).toHaveAttribute('href', 'tel:+1 902 555 0100');
  });

  it('falls back to an em dash with no address and no contact, and ignores address values that are not text', () => {
    render(list({ sites: [site(1), { ...site(2), address: { line1: { nested: true }, city: 'Austin', state: 7 } }] }));
    expect(within(row('s1')).getAllByText('—')).toHaveLength(2);
    expect(row('s2')).toHaveTextContent('Austin');
    expect(row('s2')).not.toHaveTextContent('object');
  });

  describe('fleet-view options (#9794), all off by default', () => {
    const fleetSite: Site = { ...site(1), id: 'aaaaaaaa-0000-4000-8000-000000000001', orgId: 'org-a', orgName: 'Alpha Co' };

    it('renders no Organization column and no device-count link by default', () => {
      render(list({ sites: [fleetSite] }));
      expect(screen.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
      expect(screen.queryByTestId(`sites-device-count-link-${fleetSite.id}`)).toBeNull();
    });

    it("showOrgColumn adds an Organization column with each row's org name", () => {
      render(list({ sites: [fleetSite, { ...site(2), orgName: null }], showOrgColumn: true }));
      expect(screen.getByRole('columnheader', { name: /Organization/ })).toBeInTheDocument();
      expect(row(fleetSite.id)).toHaveTextContent('Alpha Co');
      expect(within(row('s2')).getAllByText('—')).toHaveLength(3);
    });

    it('linkOrg makes the name of the organization a real link', () => {
      const { rerender } = render(list({ sites: [fleetSite], showOrgColumn: true }));
      expect(screen.queryByRole('link', { name: 'Alpha Co' })).toBeNull();
      rerender(list({ sites: [fleetSite], showOrgColumn: true, linkOrg: true }));
      expect(within(row(fleetSite.id)).getByRole('link', { name: 'Alpha Co' })).toHaveAttribute('href', '/organizations/org-a');
    });

    it('deviceCountHref links the count, and a null href leaves plain text', () => {
      render(list({ sites: [fleetSite, site(2)], deviceCountHref: (s) => (s.id === fleetSite.id ? '/devices#x' : null) }));
      expect(within(row(fleetSite.id)).getByTestId(`sites-device-count-link-${fleetSite.id}`)).toHaveAttribute('href', '/devices#x');
      expect(screen.queryByTestId('sites-device-count-link-s2')).toBeNull();
    });

    it('emptyMessage overrides the empty-state copy', () => {
      render(list({ sites: [], emptyMessage: 'Nothing here' }));
      expect(screen.getByText('Nothing here')).toBeInTheDocument();
    });
  });
});
