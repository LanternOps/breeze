// The shared filter bar on the two threat lists: what a press asks the server
// for, what an address opens, and what a filter that cannot be sent does.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';

const { fetchWithAuth, navigateTo } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), navigateTo: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo,
}));

import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { answer, deferred, refuse, serve, settle, type Handler } from './readStatesTestKit';
import SecurityScansPage from './SecurityScansPage';
import VulnerabilitiesPage from './VulnerabilitiesPage';

const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const OTHER = '4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const THREAT = '5f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const LIST = '/security/threats';
const row = (name: string, extra: Record<string, unknown> = {}) => ({
  id: name, deviceId: DEVICE, deviceName: 'pc-02', deviceDisplayName: 'Kiosk', name, category: 'trojan', severity: 'critical',
  status: 'active', detectedAt: '2026-06-20T00:00:00Z', filePath: 'C:\\x.exe', ...extra,
});
const rows = (names: string[], totalPages = 1): Handler => (url) => answer({
  data: names.map((name) => row(name)),
  pagination: { page: Number(new URL(url, 'http://x').searchParams.get('page') ?? 1), limit: 50, total: 7, totalPages },
  // The list of one device has no summary.
  ...(url.startsWith(`${LIST}?`) ? { summary: { total: 7, active: 4, quarantined: 2, critical: 3 } } : {}),
});
const option = (id: string, hostname: string, displayName: string | null) => ({ id, hostname, displayName, osType: 'windows', status: 'online', siteId: null, siteName: null });
const devices: Handler = () => answer({ data: [option(DEVICE, 'pc-02', 'Kiosk'), option(OTHER, 'pc-03', null)], page: { hasMore: false, nextCursor: null, total: 2 } });

const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });

const MOUNTS = [
  { name: 'Threats page', Page: VulnerabilitiesPage, id: 'security-vulnerabilities', head: '', prefix: '', denied: 'security-vulnerabilities-denied' },
  { name: 'Threats tab', Page: SecurityScansPage, id: 'security-threat-list', head: 'threats', prefix: 'threats.', denied: 'security-threat-list-denied' },
];
const linkOf = (mount: { head: string; prefix: string }, filter: FilterConditionGroup | string | null, q = '') =>
  `#${[
    ...(mount.head ? [mount.head] : []),
    ...(filter ? [`${mount.prefix}filters=${typeof filter === 'string' ? filter : encodeListFilter(filter)}`] : []),
    ...(q ? [`${mount.prefix}q=${encodeURIComponent(q)}`] : []),
  ].join('&')}`;
/** What the address says now. */
const inAddress = (mount: { prefix: string }) => {
  const { filter, search } = parseListHash(window.location.hash, mount.prefix ? { hashPrefix: 'threats', knownTabs: ['threats', 'scans', 'sweeps'] } : {});
  return { conditions: filter?.conditions ?? [], search };
};
const follow = (hash: string) => act(() => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

const asked = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(LIST) && !url.includes('/details'));
const lastParams = () => {
  const { limit: _limit, page, ...rest } = Object.fromEntries(new URL(asked().at(-1)!, 'http://x').searchParams);
  return page && page !== '1' ? { page, ...rest } : rest;
};
const bar = (part: string) => screen.getByTestId(`threats-filter-${part}`);
const quick = (id: string) => fireEvent.click(bar(`quick-${id}`));
const addField = (key: string) => {
  fireEvent.click(bar('add'));
  fireEvent.click(bar(`field-${key}`));
};
const search = (text: string) => {
  fireEvent.change(bar('search'), { target: { value: text } });
  fireEvent.blur(bar('search'));
};
const press = (action: 'Quarantine' | 'Remove') =>
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${action}( selected)?$`) }));
const ticked = () => screen.queryAllByText('1 selected').filter((el) => !el.closest('[aria-live]'));
/** Ticks the first threat, as a person who may run commands on devices. */
const tick = () => {
  act(() => useAuthStore.setState({ user: { id: 'u1', permissions: ['read', 'execute'].map((action) => ({ resource: 'devices', action })) } } as never));
  fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getAllByRole('checkbox')[1]!);
};

let routes: Record<string, Handler>;
beforeEach(() => {
  useAuthStore.setState({ user: null });
  navigateTo.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  routes = { '/devices/options': devices, [LIST]: rows(['Emotet']) };
  serve(fetchWithAuth, routes);
  window.history.replaceState(null, '', window.location.pathname);
});
afterEach(() => {
  act(() => useOrgStore.setState({ currentOrgId: null }));
  window.history.replaceState(null, '', window.location.pathname);
});

describe.each(MOUNTS)('$name: the filter bar', (mount) => {
  const { Page, id, denied } = mount;
  const open = async (filter: FilterConditionGroup | string | null = null, q = '') => {
    window.history.replaceState(null, '', linkOf(mount, filter, q));
    const view = render(<Page />);
    await settle();
    return view;
  };

  it('offers severity, status, category, device and the date, and Advanced nowhere', async () => {
    await open();
    fireEvent.click(bar('add'));
    const offered = [...bar('fields').querySelectorAll('[data-testid^="threats-filter-field-"]')].map((el) => el.getAttribute('data-testid')!.slice('threats-filter-field-'.length));
    expect(offered.sort()).toEqual(['category', 'detectedAt', 'deviceId', 'severity', 'status']);
    expect(screen.queryByTestId('threats-filter-advanced')).toBeNull();
    // Nothing is read of the devices before one is asked for.
    expect(fetchWithAuth.mock.calls.some(([url]) => String(url).startsWith('/devices/options'))).toBe(false);
  });

  it.each([
    ['active', { status: 'active' }], ['quarantined', { status: 'quarantined' }],
    ['critical', { severity: 'critical' }], ['high', { severity: 'high' }],
  ])('the chip %s asks for its rows, and the address keeps it', async (chip, params) => {
    await open();
    quick(chip);
    await settle();
    expect(lastParams()).toEqual(params);
    const [[field, value]] = Object.entries(params) as [[string, string]];
    expect(inAddress(mount).conditions).toEqual([is(field, value)]);
    quick(chip);
    await settle();
    expect(lastParams()).toEqual({});
    expect(inAddress(mount).conditions).toEqual([]);
  });

  it('a field takes one value: another one replaces the first, from a chip or from Add', async () => {
    await open(and(is('severity', 'low')));
    quick('high');
    await settle();
    expect(lastParams()).toEqual({ severity: 'high' });
    addField('severity');
    await settle();
    expect(inAddress(mount).conditions).toEqual([is('severity', 'critical')]);
    expect(lastParams()).toEqual({ severity: 'critical' });
  });

  it('opens every condition of a link together', async () => {
    await open(and(is('severity', 'high'), is('status', 'restored'), is('category', 'pup')), 'emo');
    expect(asked()).toHaveLength(1);
    expect(lastParams()).toEqual({ severity: 'high', status: 'restored', category: 'pup', search: 'emo' });
    expect(bar('search')).toHaveValue('emo');
    expect(bar('chip-status')).toHaveTextContent('Status is Restored');
  });

  it('a range of days asks from the start of the first to the end of the last', async () => {
    await open();
    addField('detectedAt');
    await settle();
    expect(asked()).toHaveLength(1);
    fireEvent.change(screen.getByTestId('value-range-from'), { target: { value: '2026-06-01' } });
    fireEvent.change(screen.getByTestId('value-range-to'), { target: { value: '2026-06-03' } });
    fireEvent.click(bar('chip-detectedAt-apply'));
    await settle();
    const [start, end] = [new Date(2026, 5, 1).toISOString(), new Date(new Date(2026, 5, 4).getTime() - 1).toISOString()];
    expect(lastParams()).toEqual({ startDate: start, endDate: end });
    expect(bar('chip-detectedAt')).toHaveTextContent('2026-06-01 – 2026-06-03');
  });

  describe('the device', () => {
    it('is found by its name, and its chip says the name', async () => {
      await open();
      addField('deviceId');
      await settle();
      expect(asked()).toHaveLength(1);
      // Without a choice there is no condition.
      fireEvent.click(bar('chip-deviceId-apply'));
      await settle();
      expect(inAddress(mount).conditions).toEqual([]);
      expect(asked()).toHaveLength(1);
      addField('deviceId');
      fireEvent.click(await screen.findByTestId(`device-condition-picker-option-${DEVICE}`));
      fireEvent.click(bar('chip-deviceId-apply'));
      await settle();
      expect(asked().at(-1)!.startsWith(`${LIST}/${DEVICE}?`)).toBe(true);
      expect(bar('chip-deviceId')).toHaveTextContent('Device is Kiosk');
      expect(inAddress(mount).conditions).toEqual([is('deviceId', DEVICE)]);
    });

    it('opening its editor changes nothing', async () => {
      await open(and(is('deviceId', DEVICE)));
      const [before, count] = [window.location.hash, asked().length];
      fireEvent.click(bar('chip-deviceId'));
      await screen.findByTestId(`device-condition-picker-option-${OTHER}`);
      await settle();
      expect(window.location.hash).toBe(before);
      expect(asked()).toHaveLength(count);
    });

    it('a search for its own name shows all its threats, also after a reload; any other text is sent', async () => {
      await open(and(is('deviceId', DEVICE)), 'PC-02');
      expect(asked()).toHaveLength(1);
      expect(lastParams()).toEqual({});
      search('emotet');
      await settle();
      expect(lastParams()).toEqual({ search: 'emotet' });
    });

    it.each([
      ['cannot be read', refuse],
      ['do not hold it', (() => answer({ data: [], page: { hasMore: false, nextCursor: null, total: 0 } })) as Handler],
    ])('a link with a device and a search is read also when the devices %s', async (_name, handler) => {
      routes['/devices/options'] = handler;
      await open(and(is('deviceId', DEVICE)), 'emotet');
      expect(asked()).toHaveLength(1);
      expect(lastParams()).toEqual({ search: 'emotet' });
      expect(screen.getAllByText('Emotet').length).toBeGreaterThan(0);
    });

    it('is named by its threats, and searched for, when the devices cannot be read', async () => {
      routes['/devices/options'] = refuse;
      await open(and(is('deviceId', DEVICE)));
      expect(bar('chip-deviceId')).toHaveTextContent('Device is Kiosk');
      search('emotet');
      await settle();
      expect(lastParams()).toEqual({ search: 'emotet' });
    });
  });

  describe('a filter the list cannot be asked for', () => {
    it.each([
      ['a second value', and(is('severity', ['high', 'low'], 'in'))],
      ['"is not"', and(is('status', 'active', 'notEquals'), is('severity', 'high'))],
      ['a group', and(is('severity', 'high'), and(is('status', 'active')))],
      ['a value nobody knows', and(is('severity', 'bogus'))],
      ['a damaged link', 'damaged'],
    ])('%s: nothing is asked for or shown, and the bar says so', async (_name, filter) => {
      await open(filter);
      expect(asked()).toEqual([]);
      expect(screen.getByTestId(`${id}-held`)).toBeInTheDocument();
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByText(/match your filters|matches your filters|No threats/)).toBeNull();
      expect(bar('active')).not.toBeEmptyDOMElement();
      fireEvent.click(screen.getByTestId(`${id}-held-clear`));
      expect((await screen.findAllByText('Emotet')).length).toBeGreaterThan(0);
      expect(inAddress(mount)).toEqual({ conditions: [], search: '' });
    });

    it('takes the rows, the ticks and an open question with it', async () => {
      await open();
      tick();
      press('Quarantine');
      expect(screen.getByTestId('threat-action-dialog')).toBeInTheDocument();
      follow(linkOf(mount, 'damaged'));
      await settle();
      expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
      expect(screen.queryByText('Emotet')).toBeNull();
      expect(ticked()).toEqual([]);
      follow(linkOf(mount, null));
      await settle();
      expect(screen.getAllByText('Emotet').length).toBeGreaterThan(0);
      expect(ticked()).toEqual([]);
    });
  });

  it('an open question goes away with the filter it was asked under', async () => {
    await open();
    tick();
    press('Remove');
    follow(linkOf(mount, and(is('severity', 'high'))));
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    await settle();
    expect(ticked()).toEqual([]);
    expect(fetchWithAuth.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('ticks go with the filter also when its rows cannot be read, and do not come back with the first filter', async () => {
    await open();
    tick();
    expect(ticked()).toHaveLength(1);
    routes[LIST] = (url) => (url.includes('severity=high') ? answer({}, 500) : rows(['Emotet'])(url));
    quick('high');
    expect(await screen.findByTestId(`${id}-error`)).toBeInTheDocument();
    expect(ticked()).toEqual([]);
    quick('high');
    expect((await screen.findAllByText('Emotet')).length).toBeGreaterThan(0);
    expect(ticked()).toEqual([]);
    expect(screen.queryByTestId(`${id}-error`)).toBeNull();
  });

  it('a refusal hides the rows, never the bar, and what is typed stays', async () => {
    await open();
    fireEvent.change(bar('search'), { target: { value: 'emo' } });
    const box = bar('search');
    routes[LIST] = refuse;
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(await screen.findByTestId(denied)).toBeInTheDocument();
    expect(screen.queryByText('Emotet')).toBeNull();
    expect(bar('search')).toBe(box);
    expect(box).toHaveValue('emo');
    routes[LIST] = rows(['Trickbot']);
    fireEvent.blur(box);
    expect((await screen.findAllByText('Trickbot')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId(denied)).toBeNull();
  });

  it('a refusal of a later page takes the pager with it', async () => {
    routes[LIST] = rows(['Emotet'], 3);
    await open();
    expect(screen.getByTestId(`${id}-pager`)).toBeInTheDocument();
    routes[LIST] = refuse;
    fireEvent.click(screen.getByTestId(`${id}-pager-next`));
    expect(await screen.findByTestId(denied)).toBeInTheDocument();
    expect(screen.queryByTestId(`${id}-pager`)).toBeNull();
    expect(screen.queryByText(/135|7 total|match your filters/)).toBeNull();
  });

  it('what was refused does not come back while its filter is read again', async () => {
    await open();
    routes[LIST] = refuse;
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await screen.findByTestId(denied);
    routes[LIST] = () => new Promise<Response>(() => {});
    quick('high');
    await settle();
    quick('high');
    await settle();
    expect(screen.queryByText('Emotet')).toBeNull();
    expect(screen.queryByTestId(denied)).toBeNull();
    expect(await screen.findByTestId(`${id}-loading`)).toBeInTheDocument();
  });

  it('offers Clear for a search alone', async () => {
    routes[LIST] = (url) => (url.includes('search=') ? rows([])(url) : rows(['Emotet'])(url));
    await open(null, 'zzz');
    expect(bar('clear')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId(`${id}-no-match-clear-filters`));
    expect((await screen.findAllByText('Emotet')).length).toBeGreaterThan(0);
    expect(bar('search')).toHaveValue('');
  });

  it('A then B, and A then A: a link followed on the open list shows what it says', async () => {
    const a = linkOf(mount, and(is('severity', 'high')));
    const b = linkOf(mount, and(is('status', 'active')), 'emo');
    await open(and(is('severity', 'high')));
    follow(b);
    await settle();
    expect(lastParams()).toEqual({ status: 'active', search: 'emo' });
    follow(a);
    follow(a);
    await settle();
    expect(lastParams()).toEqual({ severity: 'high' });
    expect(bar('search')).toHaveValue('');
  });

  it('after a switch of the organization only the conditions stay that mean the same there', async () => {
    await open(and(is('severity', 'high'), is('deviceId', DEVICE), is('detectedAt', '2026-06-01', 'greaterThanOrEquals')), 'pc');
    expect(`#${orgSwitchKeptHash()}`).toBe(linkOf(mount, and(is('severity', 'high'), is('detectedAt', '2026-06-01', 'greaterThanOrEquals'))));
  });

  it('an older answer does not replace a newer one', async () => {
    const slow = deferred<Response>();
    routes[LIST] = (url) => (url.includes('severity=high') ? slow.promise : rows(['Newer'])(url));
    await open(and(is('severity', 'high')));
    quick('high');
    await screen.findAllByText('Newer');
    slow.resolve(await rows(['Older'])(`${LIST}?`));
    await settle();
    expect(screen.queryByText('Older')).toBeNull();
  });
});

describe('Threats page: links from before the bar', () => {
  it.each([
    ['#status=active', { status: 'active' }],
    ['#severity=critical', { severity: 'critical' }],
    ['#category=trojan', { category: 'trojan' }],
    ['#search=emotet', { search: 'emotet' }],
    ['#status=active&severity=high&category=trojan&search=a%2Cb', { status: 'active', severity: 'high', category: 'trojan', search: 'a,b' }],
  ])('%s opens the same rows, in one read, and is written in the new form', async (hash, params) => {
    window.history.replaceState(null, '', hash);
    render(<VulnerabilitiesPage />);
    await settle();
    expect(asked()).toHaveLength(1);
    expect(lastParams()).toEqual(params);
    expect(window.location.hash).toMatch(/^#(filters|q)=/);
  });

  it('one followed on the open page is read as well', async () => {
    render(<VulnerabilitiesPage />);
    await settle();
    follow('#status=active');
    await settle();
    expect(lastParams()).toEqual({ status: 'active' });
  });

  it('a value nobody knows holds the list', async () => {
    window.history.replaceState(null, '', '#severity=bogus');
    render(<VulnerabilitiesPage />);
    await settle();
    expect(asked()).toEqual([]);
    expect(screen.getByTestId('security-vulnerabilities-held')).toBeInTheDocument();
  });
});

describe('Threats page: the four numbers', () => {
  const numbers = () => ['Total', 'Critical', 'Active', 'Quarantined'].map((label) => {
    const tile = screen.queryAllByText(label).map((el) => el.closest('.rounded-lg')).find((el) => el?.querySelector('.text-xl'));
    return tile?.querySelector('.text-xl')?.textContent;
  });
  const NONE = ['—', '—', '—', '—'];
  const start = async (hash = '') => {
    window.history.replaceState(null, '', hash || window.location.pathname);
    render(<VulnerabilitiesPage />);
    await settle();
  };

  it('are those of the rows on screen', async () => {
    await start();
    expect(numbers()).toEqual(['7', '3', '4', '2']);
  });

  it('are not shown while a filter is held, nor while another one is read', async () => {
    await start(linkOf(MOUNTS[0]!, 'damaged'));
    expect(numbers()).toEqual(NONE);
    const slow = deferred<Response>();
    routes[LIST] = () => slow.promise;
    follow('#');
    await settle();
    expect(numbers()).toEqual(NONE);
    slow.resolve(await rows(['Emotet'])(`${LIST}?`));
    await settle();
    expect(numbers()).toEqual(['7', '3', '4', '2']);
    routes[LIST] = () => new Promise<Response>(() => {});
    quick('high');
    await settle();
    expect(numbers()).toEqual(NONE);
  });

  it('of one device: only the total, for its list counts no more', async () => {
    await start();
    follow(linkOf(MOUNTS[0]!, and(is('deviceId', DEVICE))));
    await settle();
    expect(numbers()).toEqual(['7', '—', '—', '—']);
  });

  it('are gone after a refusal', async () => {
    await start();
    routes[LIST] = refuse;
    quick('high');
    await screen.findByTestId('security-vulnerabilities-denied');
    expect(numbers()).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('Threats tab: the address', () => {
  const tab = MOUNTS[1]!;
  const details: Handler = () => answer({ data: { threat: row('Emotet', { id: THREAT }), rule: null } });
  const start = async (hash: string) => {
    routes = { '/devices/options': devices, [`${LIST}/${THREAT}/details`]: details, [LIST]: (url) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
      return answer({ data: [row(`On page ${page}`, { id: THREAT })], pagination: { page, limit: 100, total: 135, totalPages: 2 } });
    } };
    serve(fetchWithAuth, routes);
    window.history.replaceState(null, '', hash);
    const view = render(<SecurityScansPage />);
    await settle();
    return view;
  };
  const high = linkOf(tab, and(is('severity', 'high')), 'emo');

  it('keeps the filter, the search and the page while a threat is open, and on a reload', async () => {
    const first = await start(high);
    fireEvent.click(screen.getByTestId('security-threat-list-pager-next'));
    await settle();
    expect(lastParams()).toEqual({ page: '2', severity: 'high', search: 'emo' });
    fireEvent.click(screen.getAllByTestId(`threat-open-${THREAT}`)[0]!);
    expect(await screen.findByTestId('security-threat-detail')).toBeInTheDocument();
    expect(inAddress(tab)).toEqual({ conditions: [is('severity', 'high')], search: 'emo' });
    first.unmount();
    render(<SecurityScansPage />);
    fireEvent.click(await screen.findByTestId('security-threat-detail-close'));
    await settle();
    expect(lastParams()).toEqual({ page: '2', severity: 'high', search: 'emo' });
    expect(window.location.hash).toContain('page=2');
  });

  it('a change of the filter starts at page 1 in one read, and adds no step to Back', async () => {
    await start('#threats&page=2');
    expect(lastParams()).toEqual({ page: '2' });
    const [reads, steps] = [asked().length, window.history.length];
    quick('high');
    await settle();
    expect(asked()).toHaveLength(reads + 1);
    expect(lastParams()).toEqual({ severity: 'high' });
    expect(window.location.hash).not.toContain('page=');
    expect(window.history.length).toBe(steps);
  });

  it('a link to one threat over a filtered list keeps the list: one, then another, then the same', async () => {
    await start(`${high}&page=2`);
    for (const id of [THREAT, OTHER, OTHER]) {
      follow(`#threats&threat=${id}`);
      expect(await screen.findByTestId('security-threat-detail')).toBeInTheDocument();
      await settle();
    }
    fireEvent.click(screen.getByTestId('security-threat-detail-close'));
    await settle();
    expect(lastParams()).toEqual({ page: '2', severity: 'high', search: 'emo' });
  });

  it('other tabs leave the filter alone, and take nothing of it for their own', async () => {
    await start(high);
    fireEvent.click(screen.getByTestId('security-scans-tab-sweeps'));
    await settle();
    follow(`#sweeps&group=${DEVICE}`);
    await settle();
    expect(window.location.hash).toContain(`group=${DEVICE}`);
    fireEvent.click(screen.getByTestId('security-scans-tab-threats'));
    await settle();
    expect(lastParams()).toEqual({ severity: 'high', search: 'emo' });
    expect(window.location.hash).not.toContain('group=');
  });

  it('keeps keys it does not know', async () => {
    await start('#threats&other=1');
    fireEvent.click(screen.getAllByTestId(`threat-open-${THREAT}`)[0]!);
    await settle();
    expect(window.location.hash).toContain('other=1');
  });

  it('#threats alone shows every threat', async () => {
    await start(high);
    follow('#threats');
    await settle();
    expect(lastParams()).toEqual({});
  });

  it('keeps its place after a switch of the organization only on this tab', async () => {
    await start('#scans');
    expect(orgSwitchKeptHash()).toBeNull();
  });
});
