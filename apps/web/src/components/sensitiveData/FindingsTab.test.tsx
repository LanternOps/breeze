/** The search of the findings asks the server, and "select all" ticks what it answered (#809). */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../../stores/auth';
import { answer, deferred, FAULTS, serve, settle, type Handler } from '../security/readStatesTestKit';
import FindingsTab from './FindingsTab';

const finding = (id: string, filePath: string) => ({
  id, deviceId: 'dev-1', deviceName: 'host-1', filePath, dataType: 'credential', patternId: 'aws_access_key', risk: 'high',
  confidence: 0.9, status: 'open', lastSeenAt: '2026-05-21T00:00:00Z', createdAt: '2026-05-21T00:00:00Z',
});
const ALL = [
  ...['cache/x', 'lock', 'log', 'registry', 'tmp'].map((name, i) => finding(`f${i}`, `/home/u/.npm/${name}`)),
  ...Array.from({ length: 20 }, (_, i) => finding(`o${i}`, `/var/log/other-${i}.txt`)),
];
/** As the server does: a part of the path, over every finding. */
const report: Handler = (url) => {
  const search = new URL(url, 'http://x').searchParams.get('search') ?? '';
  const rows = ALL.filter((f) => f.filePath.includes(search));
  return answer({ data: rows, pagination: { page: 1, limit: 50, total: rows.length, totalPages: 1 } });
};

let routes: Record<string, Handler>;
const asked = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/sensitive-data/report'))
  .map((url) => new URL(url, 'http://x').searchParams);
const rows = () => screen.getAllByRole('row').slice(1);
const box = () => screen.getByRole('textbox', { name: 'Search file paths and devices of all findings' });
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const tickAll = () => fireEvent.click(within(screen.getByRole('table')).getAllByRole('checkbox')[0]!);
const start = async (hash = '') => {
  window.location.hash = hash;
  const page = render(<FindingsTab />);
  await screen.findByRole('table');
  return page;
};

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] }, preferencesUnread: false } as never);
  localStorage.clear();
  routes = { '/sensitive-data/report': report };
  serve(fetchWithAuth, routes);
});
afterEach(() => { window.location.hash = ''; });

describe('the search of the findings', () => {
  it('asks the server once, after a pause in typing, and shows what it found', async () => {
    await start();
    for (const text of ['.', '.n', '.np', '.npm']) type(text);
    expect(asked()).toHaveLength(1);
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(asked().slice(1).map((query) => query.get('search'))).toEqual(['.npm']);
  });

  it('goes back to page 1, and keeps the words in the address beside the filters', async () => {
    routes['/sensitive-data/report'] = () => answer({ data: ALL, pagination: { total: 300 } });
    await start('#findings&risk=high&page=3');
    expect(asked()[0]!.get('page')).toBe('3');
    type('cards');
    await waitFor(() => expect(asked().at(-1)!.get('search')).toBe('cards'));
    expect(asked().at(-1)!.get('page')).toBe('1');
    expect(asked().at(-1)!.get('risk')).toBe('high');
    expect(window.location.hash).toMatch(/^#findings&/);
    expect(window.location.hash).toContain('&risk=high');
    expect(window.location.hash).toContain('&q=cards');
    expect(window.location.hash).not.toContain('page=');
  });

  it('comes back from the address after a reload, with filter, page and page size', async () => {
    routes['/sensitive-data/report'] = () => answer({ data: ALL, pagination: { total: 300 } });
    await start('#findings&risk=high&q=npm&page=3&size=25');
    expect(asked().map(String)).toEqual(['page=3&limit=25&risk=high&search=npm']);
    expect(box()).toHaveValue('npm');
    await settle();
    expect(window.location.hash).toContain('page=3');
  });

  it('shows the last search when the answer to an earlier one comes after it', async () => {
    const slow = deferred<Response>();
    routes['/sensitive-data/report'] = (url) => (url.includes('search=slow') ? slow.promise : report(url));
    await start();
    type('slow');
    await waitFor(() => expect(asked().at(-1)!.get('search')).toBe('slow'));
    type('.npm');
    await waitFor(() => expect(rows()).toHaveLength(5));
    await act(async () => slow.resolve(answer({ data: [finding('late', '/late.txt')], pagination: { total: 1 } })));
    await settle();
    expect(screen.queryAllByText('/late.txt')).toHaveLength(0);
    expect(rows()).toHaveLength(5);
  });

  it('says what was searched, and where, when nothing matches, and clears search and filters together', async () => {
    await start('#findings&risk=high');
    type('no-such-path');
    const none = await screen.findByTestId('sensitive-findings-no-search-match');
    expect(none).toHaveTextContent('No finding has “no-such-path” in its file path or in the name of its device.');
    expect(screen.queryByTestId('sensitive-findings-clean')).toBeNull();
    fireEvent.click(within(none).getByRole('button', { name: 'Clear search and filters' }));
    await waitFor(() => expect(rows()).toHaveLength(25));
    expect(box()).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Risk' })).toHaveValue('');
    expect(window.location.hash).not.toMatch(/q=|risk=/);
  });

  it.each([
    ['another search', () => type('zyx'), /zyx/],
    ['no search', () => fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' })), /No sensitive data found|Nothing has been scanned/],
  ])('says nothing of %s before the server answered it', async (_name, change, claim) => {
    const slow = deferred<Response>();
    routes['/sensitive-data/report'] = (url) => (url.includes('search=zzz') ? answer({ data: [], pagination: { total: 0 } }) : slow.promise);
    window.location.hash = '#findings&q=zzz';
    const { container } = render(<FindingsTab />);
    await screen.findByTestId('sensitive-findings-no-search-match');
    change();
    await settle();
    expect(container.textContent).not.toMatch(claim);
    await act(async () => { await new Promise((done) => setTimeout(done, 350)); });
    await settle();
    expect(container.textContent).not.toMatch(claim);
    await act(async () => slow.resolve(answer({ data: [], pagination: { total: 0 } })));
    await waitFor(() => expect(container.textContent).toMatch(claim));
  });

  it('takes spaces alone for no search', async () => {
    await start();
    type('   ');
    await settle();
    await new Promise((done) => setTimeout(done, 350));
    expect(asked().filter((query) => query.has('search'))).toEqual([]);
  });

  it('says why there are none, not that nothing matches, when spaces are all that was typed', async () => {
    routes['/sensitive-data/report'] = () => answer({ data: [], pagination: { total: 0 } });
    routes['/sensitive-data/scans'] = () => answer({ data: [] });
    window.location.hash = '#findings&q=%20%20';
    render(<FindingsTab />);
    expect(await screen.findByText('Nothing has been scanned yet')).toBeInTheDocument();
    expect(screen.queryByTestId('sensitive-findings-no-match')).toBeNull();
  });

  it('still says that nothing matches when a filter is set beside the spaces', async () => {
    routes['/sensitive-data/report'] = () => answer({ data: [], pagination: { total: 0 } });
    window.location.hash = '#findings&risk=low&q=%20%20';
    render(<FindingsTab />);
    expect(await screen.findByTestId('sensitive-findings-no-match')).toBeInTheDocument();
  });
});

describe('a page that cannot be read', () => {
  it.each(FAULTS)('takes the rows away and keeps a way back after %s', async (_name, fault) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    routes['/sensitive-data/report'] = (url) => (url.includes('page=1&') ? answer({ data: ALL, pagination: { total: 300 } }) : fault(url));
    const { container } = await start();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByTestId('sensitive-findings-state-error');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryAllByText(/other-1\.txt/)).toHaveLength(0);
    expect(window.location.hash).toContain('page=2');
    expect(container.textContent).not.toMatch(/No findings|No sensitive data found|Nothing has been scanned|\{\{/);
    fireEvent.click(screen.getByRole('button', { name: 'First page' }));
    await screen.findByRole('table');
    expect(screen.queryByTestId('sensitive-findings-state-error')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'First page' })).toHaveLength(1);
  });
});

describe('a page that is left before it answers', () => {
  it('still offers the first page when the one gone back to fails', async () => {
    let reads = 0;
    routes['/sensitive-data/report'] = (url) => {
      if (url.includes('page=3&')) return new Promise<Response>(() => {});
      reads += 1;
      return reads === 1 ? answer({ data: ALL, pagination: { total: 300 } }) : answer({}, 500);
    };
    await start('#findings&page=2&size=50');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await screen.findByTestId('sensitive-findings-state-error');
    expect(screen.getByRole('button', { name: 'First page' })).toBeInTheDocument();
  });

  it('offers the first page when the page of a link cannot be read', async () => {
    routes['/sensitive-data/report'] = (url) =>
      url.includes('page=1&') ? answer({ data: ALL, pagination: { total: 300 } }) : answer({}, 500);
    window.location.hash = '#findings&page=2&size=50';
    render(<FindingsTab />);
    await screen.findByTestId('sensitive-findings-state-error');
    fireEvent.click(screen.getByRole('button', { name: 'First page' }));
    await screen.findByRole('table');
    expect(screen.queryByTestId('sensitive-findings-state-error')).toBeNull();
  });
});

describe('"select all" of the findings', () => {
  it('ticks every row of the page', async () => {
    await start();
    tickAll();
    expect(screen.getByTestId('sensitive-findings-bulk')).toHaveTextContent('25 selected');
  });

  it('ticks only what the search found', async () => {
    await start();
    type('.npm');
    await waitFor(() => expect(rows()).toHaveLength(5));
    tickAll();
    expect(screen.getByTestId('sensitive-findings-bulk')).toHaveTextContent(/^5 selected/);
    tickAll();
    expect(screen.queryByRole('button', { name: 'Remediate' })).toBeNull();
  });

  it('ticks nothing among the old rows while a search is on its way', async () => {
    await start();
    type('.npm');
    tickAll();
    expect(screen.queryByRole('button', { name: 'Remediate' })).toBeNull();
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(screen.queryByRole('button', { name: 'Remediate' })).toBeNull();
  });
});

describe('the table of the findings', () => {
  it('offers no order, since the server has only one, and lets a person choose the columns', async () => {
    await start('#findings&sort=risk.asc');
    for (const header of screen.getAllByRole('columnheader')) expect(within(header).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByTestId('sensitive-findings-columns-trigger'));
    fireEvent.click(within(screen.getByTestId('sensitive-findings-columns-option-pattern')).getByRole('checkbox'));
    expect(screen.queryByRole('columnheader', { name: 'Pattern' })).toBeNull();
  });

  it('remembers the page size a person chose', async () => {
    const first = await start();
    fireEvent.change(screen.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '25' } });
    await waitFor(() => expect(asked().at(-1)!.get('limit')).toBe('25'));
    expect(window.location.hash).toContain('size=25');
    first.unmount();
    await start();
    expect(asked().at(-1)!.get('limit')).toBe('25');
  });
});

describe('a page past the end', () => {
  it('goes back to the last page that is left, and never says that there is nothing', async () => {
    routes['/sensitive-data/report'] = (url) => answer({ data: url.includes('page=2&') ? [] : ALL, pagination: { total: 25 } });
    window.location.hash = '#findings&page=2&size=50';
    const { container } = render(<FindingsTab />);
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(container.textContent ?? ''));
    watch.observe(container, { childList: true, subtree: true, characterData: true });
    await waitFor(() => expect(screen.getAllByText('/home/u/.npm/lock').length).toBeGreaterThan(0));
    watch.disconnect();
    expect(seen.filter((text) => /No sensitive data found|Nothing has been scanned|No findings/.test(text))).toEqual([]);
    expect(asked().map((query) => query.get('page'))).toEqual(['2', '1']);
  });
});

describe('which file and which device a finding is about', () => {
  const heads = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((th) => th.textContent?.trim()).filter(Boolean);

  it('shows the device directly behind the path, and the risk and the status before the pattern', async () => {
    await start();
    await waitFor(() => expect(rows()).toHaveLength(25));
    expect(heads().slice(0, 6)).toEqual(['File Path', 'Device', 'Type', 'Risk', 'Status', 'Pattern']);
  });

  it('tells two long paths apart by their file names', async () => {
    const folder = '/srv/share/finance/archive/customers/2026/exports/';
    routes['/sensitive-data/report'] = () => answer({ data: [finding('a', `${folder}cards-a.csv`), finding('b', `${folder}cards-b.csv`)], pagination: { total: 2 } });
    await start();
    await waitFor(() => expect(rows()).toHaveLength(2));
    for (const [i, name] of ['cards-a.csv', 'cards-b.csv'].entries()) {
      const short = rows()[i]!.querySelector('[aria-hidden="true"]');
      expect(short?.textContent).toMatch(new RegExp(`^/srv/share/fin….*${name}$`));
    }
  });

  it('gives the name of the device a line of its own, on a card under the path', async () => {
    await start();
    const card = (await screen.findAllByText('/home/u/.npm/lock')).map((node) => node.closest('li')).find(Boolean)!;
    const device = within(card).getByText('host-1').closest('[data-finding-device]')!;
    expect(device).toHaveClass('[&>div]:flex-wrap', '[&>div>:first-child]:basis-full');
    expect(within(card).queryByText('Device')).toBeNull();
  });
});

// At 1280 px the table ends after about six columns.
it('says whether a finding is open beside its risk', async () => {
  await start();
  const heads = within(screen.getByRole('table')).getAllByRole('columnheader').map((head) => head.textContent);
  expect(heads).toContain('Risk');
  expect(heads.indexOf('Status')).toBe(heads.indexOf('Risk') + 1);
});
