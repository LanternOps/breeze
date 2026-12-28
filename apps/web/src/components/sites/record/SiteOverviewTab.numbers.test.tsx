import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteOverviewTab from './SiteOverviewTab';
import { parseDiscoveryHash } from '@/components/discovery/discoveryHash';
import { parseQueueHash } from '@/components/tickets/ticketsPageHash';
import { useOrgStore } from '@/stores/orgStore';

const granted = vi.hoisted(() => new Set<string>());
const fetchMock = vi.hoisted(() => vi.fn());
const navigateTo = vi.hoisted(() => vi.fn());
const applyOrgSwitch = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo,
}));
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch,
}));

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_SITE = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC', address: null, contact: null };

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const refused = (status: number) => ({ ok: false, status, json: async () => ({ error: 'no' }) });
const paged = (total: number) => ok({ data: [], pagination: { total } });

/** The answer of each list the strip counts, by its path. */
let answers: Record<string, unknown>;
const asked = () => fetchMock.mock.calls.map(([url]) => String(url));
const askedFor = (path: string) => {
  const url = asked().find((u) => u.split('?')[0] === path);
  return url ? new URLSearchParams(url.split('?')[1] ?? '') : null;
};
const number = (id: string) => screen.queryByTestId(`record-jump-off-${id}-count`)?.textContent ?? null;
const NUMBERS = ['siteDeviceTickets', 'networkMonitoring', 'printers', 'networkBaselines', 'networkChanges', 'software'] as const;

beforeEach(() => {
  granted.clear();
  granted.add('devices:read').add('tickets:read');
  answers = {
    '/tickets': paged(6),
    '/monitoring/assets': ok({ data: [{}, {}, {}] }),
    '/monitoring/printers': ok({ printers: [{}, {}], truncated: false, summary: {} }),
    '/network/baselines': paged(5),
    '/network/changes': paged(8),
    '/software-inventory': paged(120),
  };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => answers[url.split('?')[0]] ?? ok({}));
  navigateTo.mockReset();
  applyOrgSwitch.mockClear();
  useOrgStore.setState({ currentOrgId: ORG_ID, organizations: [{ id: ORG_ID, name: 'Org One' }] as never });
});

describe('SiteOverviewTab: a number on each list the strip links', () => {
  it('shows how many open tickets, monitored assets, printers, baselines, changes and programs the site has', async () => {
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(NUMBERS.map(number)).toEqual(['6', '3', '2', '5', '8', '120']));
  });

  it('counts the rows its link opens: this site, in its organization, one row read of a paged list', async () => {
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(number('software')).toBe('120'));
    const paths = ['/tickets', '/monitoring/assets', '/monitoring/printers', '/network/baselines', '/network/changes', '/software-inventory'];
    for (const path of paths) expect(askedFor(path)?.get('siteId'), path).toBe(SITE_ID);
    for (const path of ['/tickets', '/network/baselines', '/network/changes', '/software-inventory']) {
      expect(askedFor(path)?.get('limit'), path).toBe('1');
    }
    for (const [url, init] of fetchMock.mock.calls) expect(init, String(url)).toMatchObject({ orgIdOverride: ORG_ID });
  });

  it('the tickets number is of the open queue, and so is its link and its label', async () => {
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(number('siteDeviceTickets')).toBe('6'));
    expect(askedFor('/tickets')?.get('statusGroup')).toBe('open');
    const tile = screen.getByTestId('record-jump-off-siteDeviceTickets');
    expect(tile).toHaveTextContent("Open tickets on this site's devices");
    const href = tile.getAttribute('href')!;
    expect(parseQueueHash(href.slice(href.indexOf('#')))).toMatchObject({ siteId: SITE_ID, queue: 'open', filter: null, search: '' });
  });

  it('the changes number is of the unacknowledged ones, which its link opens and its label says', async () => {
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(number('networkChanges')).toBe('8'));
    expect(askedFor('/network/changes')?.get('acknowledged')).toBe('false');
    const tile = screen.getByTestId('record-jump-off-networkChanges');
    expect(tile).toHaveTextContent('Unacknowledged network changes');
    const href = tile.getAttribute('href')!;
    expect(parseDiscoveryHash(href.slice(href.indexOf('#')))).toEqual({ tab: 'changes', siteId: SITE_ID });
  });

  it('says none in words, not as a zero', async () => {
    answers = {
      '/tickets': paged(0),
      '/monitoring/assets': ok({ data: [] }),
      '/monitoring/printers': ok({ printers: [], truncated: false }),
      '/network/baselines': paged(0),
      '/network/changes': paged(0),
      '/software-inventory': paged(0),
    };
    render(<SiteOverviewTab site={site} />);
    await waitFor(() =>
      expect(NUMBERS.map(number)).toEqual([
        'No open tickets', 'No monitored assets', 'No printers', 'No baselines', 'No unacknowledged changes', 'No software found',
      ]),
    );
  });

  it('leaves out a number it could not read, keeps its link and shows the others', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    answers['/tickets'] = refused(500);
    answers['/network/baselines'] = ok({ data: [] }); // an answer without a total
    answers['/monitoring/assets'] = ok({}); // an answer without a list
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/software-inventory')) throw new Error('network');
      return answers[url.split('?')[0]] ?? ok({});
    });
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(number('networkChanges')).toBe('8'));
    expect(number('printers')).toBe('2');
    for (const id of ['siteDeviceTickets', 'networkBaselines', 'networkMonitoring', 'software']) {
      expect(number(id), id).toBeNull();
      expect(screen.getByTestId(`record-jump-off-${id}`)).toHaveAttribute('href');
    }
  });

  it('leaves out the number of printers when the answer is cut off', async () => {
    answers['/monitoring/printers'] = ok({ printers: [{}, {}], truncated: true });
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(number('software')).toBe('120'));
    expect(number('printers')).toBeNull();
  });

  it('asks only for the lists the person may read', async () => {
    granted.delete('devices:read');
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(number('siteDeviceTickets')).toBe('6'));
    expect(asked().map((u) => u.split('?')[0]).sort()).toEqual([`/orgs/sites/${SITE_ID}/summary`, '/tickets']);
  });

  it('a slow list holds up none of the others, nor the facts', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.startsWith('/tickets') ? new Promise(() => {}) : Promise.resolve(answers[url.split('?')[0]] ?? ok({})));
    render(<SiteOverviewTab site={site} />);
    expect(screen.getByTestId('site-overview-timezone')).toHaveTextContent('UTC');
    await waitFor(() => expect(number('software')).toBe('120'));
    expect(number('siteDeviceTickets')).toBeNull();
  });

  it('a late answer of the site left does not stand on the next one', async () => {
    let answerFirst: (v: unknown) => void = () => {};
    fetchMock.mockImplementation((url: string) => {
      const [path, query] = url.split('?');
      if (path === '/tickets') {
        if (new URLSearchParams(query).get('siteId') === SITE_ID) return new Promise((resolve) => { answerFirst = resolve; });
        return Promise.resolve(paged(1));
      }
      return Promise.resolve(answers[path] ?? ok({}));
    });
    const view = render(<SiteOverviewTab site={site} />);
    view.rerender(<SiteOverviewTab site={{ ...site, id: OTHER_SITE }} />);
    await waitFor(() => expect(number('siteDeviceTickets')).toBe('1'));
    await act(async () => answerFirst(paged(99)));
    expect(number('siteDeviceTickets')).toBe('1');
  });
});

describe('SiteOverviewTab: the custom fields of the organization', () => {
  const tile = () => screen.getByTestId('record-jump-off-customFields');

  it('leads to the custom fields page, which is not of this organization alone, and names none', () => {
    render(<SiteOverviewTab site={site} />);
    expect(tile()).toHaveAttribute('href', '/settings/custom-fields');
    expect(tile()).toHaveTextContent(/^Custom Fields$/);
  });

  it('switches to the organization of the site before it opens them', () => {
    useOrgStore.setState({ currentOrgId: 'other-org' });
    render(<SiteOverviewTab site={site} />);
    fireEvent.click(tile());
    expect(applyOrgSwitch).toHaveBeenCalledWith(ORG_ID, expect.stringContaining('Org One'), '/settings/custom-fields');
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('just goes when that organization is already chosen', () => {
    render(<SiteOverviewTab site={site} />);
    fireEvent.click(tile());
    expect(navigateTo).toHaveBeenCalledWith('/settings/custom-fields');
    expect(applyOrgSwitch).not.toHaveBeenCalled();
  });

  it('is not offered without devices:read, which the page asks for', () => {
    granted.delete('devices:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-customFields')).toBeNull();
  });
});
