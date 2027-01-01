import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import NetworkBaselinesPanel from './NetworkBaselinesPanel';
import { fetchWithAuth } from '../../stores/auth';
import { rowAction, tableRows } from './rowActionsTestKit';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.setConfig({ testTimeout: 20_000 });

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const NEXT = '2027-03-04T05:06:00.000Z';
const baseline = (n: number, over: Record<string, unknown> = {}) => ({
  id: `bl-${n}`, orgId: 'org-1', siteId: 'site-1', subnet: `10.${Math.floor(n / 250)}.${n % 250}.0/24`, knownDevices: [],
  scanSchedule: { enabled: true, intervalHours: 24, nextScanAt: NEXT },
  alertSettings: {}, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', ...over,
});

let stored: unknown[];
let failMore: boolean;
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/discovery#baselines');
  stored = [baseline(1)];
  failMore = false;
  fetchMock.mockImplementation(async (rawUrl, init) => {
    if (init?.method) return res({ error: 'Permission denied' }, 403);
    const params = new URLSearchParams(String(rawUrl).split('?')[1]);
    const offset = Number(params.get('offset') ?? 0);
    if (failMore && offset > 0) return res({ error: 'down' }, 500);
    return res({ data: stored.slice(offset, offset + Number(params.get('limit'))), pagination: { total: stored.length } });
  });
});
const show = async (siteId: string | null = null) => {
  render(<NetworkBaselinesPanel currentOrgId="org-1" currentSiteId={siteId} siteOptions={[{ id: 'site-1', name: 'HQ' }]} />);
  await screen.findByTestId('responsive-table-desktop');
};
/** Narrows the list to one row, so what it holds can be asked without turning its pages. */
const search = async (text: string) => {
  fireEvent.change(screen.getByRole('textbox', { name: 'Search by subnet or site' }), { target: { value: text } });
  await waitFor(() => expect(screen.queryAllByText(text.startsWith('10.0.0.') ? '10.0.1.0/24' : '10.0.0.0/24')).toHaveLength(0));
};
const table = () => within(screen.getByTestId('responsive-table-desktop'));

it('links the site of a baseline', async () => {
  await show();
  expect(table().getByRole('link', { name: 'HQ' })).toHaveAttribute('href', '/sites/site-1');
});

describe('NetworkBaselinesPanel: more than one page', () => {
  beforeEach(() => { stored = Array.from({ length: 205 }, (_, n) => baseline(n)); });

  it('says how many of all are shown, and loads the rest', async () => {
    await show();
    expect(screen.getByText('200 of 205 baselines shown')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('baselines-load-more'));
    expect(await screen.findByText('205 baselines configured')).toBeInTheDocument();
    await search('10.0.204.');
    expect(table().getByText('10.0.204.0/24')).toBeInTheDocument();
    expect(screen.queryByTestId('baselines-load-more')).not.toBeInTheDocument();
  });

  it('reads all again when the total moved before the next page, so no row is missed', async () => {
    await show();
    // One of the first page went: the old next page would start one row too late.
    stored = stored.slice(1);
    fireEvent.click(screen.getByTestId('baselines-load-more'));
    expect(await screen.findByText('204 baselines configured')).toBeInTheDocument();
    await search('10.0.200.');
    expect(table().getByText('10.0.200.0/24')).toBeInTheDocument();
    await search('10.0.0.');
    expect(await screen.findByText('No network baselines match')).toBeInTheDocument();
  });

  it('waits with the next page while the list is read again', async () => {
    await show();
    const route = fetchMock.getMockImplementation()!;
    let answer: () => void = () => {};
    fetchMock.mockImplementation((url, init) => new Promise((resolve) => { answer = () => resolve(route(url, init)); }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByTestId('baselines-load-more')).toBeDisabled());
    answer();
    await waitFor(() => expect(screen.getByTestId('baselines-load-more')).toBeEnabled());
  });

  it('a next page that fails is said, and the rows stay', async () => {
    failMore = true;
    await show();
    fireEvent.click(screen.getByTestId('baselines-load-more'));
    expect(await screen.findByTestId('baselines-load-more-error')).toHaveTextContent('The next baselines could not be loaded');
    expect(screen.getByText('200 of 205 baselines shown')).toBeInTheDocument();
  });
});

describe('NetworkBaselinesPanel: search and order', () => {
  const subnets = () => tableRows().map((row) => /^[\d.]+\/\d+/.exec(row.textContent ?? '')?.[0]);

  it('sorts and searches when every baseline is loaded', async () => {
    stored = [baseline(3), baseline(1), baseline(2, { siteId: 'site-2' })];
    await show();
    fireEvent.click(screen.getByTestId('network-baselines-table-sort-subnet'));
    await waitFor(() => expect(subnets()).toEqual(['10.0.1.0/24', '10.0.2.0/24', '10.0.3.0/24']));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search by subnet or site' }), { target: { value: 'hq' } });
    await waitFor(() => expect(subnets()).toEqual(['10.0.1.0/24', '10.0.3.0/24']));
  });

  it('while some are not loaded it offers no order, and says what the search covers', async () => {
    stored = Array.from({ length: 205 }, (_, n) => baseline(n));
    await show();
    expect(screen.queryByTestId('network-baselines-table-sort-subnet')).toBeNull();
    expect(screen.getByText('This list is not complete. The search only covers the baselines loaded so far.')).toBeInTheDocument();
    expect(screen.getByText('Page numbers and totals count only the loaded baselines.')).toBeInTheDocument();
    const search = screen.getByRole('textbox', { name: 'Search by subnet or site' });
    fireEvent.change(search, { target: { value: '10.0.204' } });
    expect(await screen.findByText('None of the loaded baselines match')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('baselines-load-more'));
    expect(await screen.findByTestId('network-baselines-table-sort-subnet')).toBeInTheDocument();
    expect(screen.queryByTestId('network-baselines-cut')).toBeNull();
  });
});

describe('NetworkBaselinesPanel: the form', () => {
  it('keeps what is typed, and the baseline it is for, while the list is read again and no longer holds it', async () => {
    await show();
    fireEvent.click(rowAction('Edit'));
    fireEvent.change(await screen.findByRole('spinbutton'), { target: { value: '12' } });
    stored = [];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText(/No network baselines yet/)).toBeInTheDocument();
    expect(screen.getByRole('spinbutton')).toHaveValue(12);
    expect(screen.getByText('Edit Baseline')).toBeInTheDocument();
  });

  it('after a refusal the actions of a row stay, off, and say why', async () => {
    await show();
    fireEvent.click(rowAction('Run now'));
    await screen.findByText(/Your role may not be allowed to change devices/);
    const item = rowAction('Delete').closest('[role=menuitem]');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('Switched off: the server refused the last change');
  });
});

describe('NetworkBaselinesPanel: one baseline', () => {
  it('a running schedule names its next scan', async () => {
    await show();
    expect(table().getByText(/^Next: .*2027/)).toBeInTheDocument();
  });

  it.each([
    ['paused', { scanSchedule: { enabled: false, intervalHours: 24, nextScanAt: NEXT } }],
    ['held', { scheduleBlockedReason: 'authority_revoked' }],
    ['without a next time', { scanSchedule: { enabled: true, intervalHours: 24 } }],
  ])('a baseline that is %s names no next scan', async (_name, over) => {
    stored = [baseline(1, over)];
    await show();
    expect(screen.queryByText(/^Next:/)).not.toBeInTheDocument();
  });

  it('"Changes" is a link to the changes of this baseline, on the site of the page', async () => {
    await show();
    expect(table().getByRole('link', { name: 'Changes' })).toHaveAttribute('href', '#changes&changes.baseline=bl-1');
  });

  it('keeps the site of the page in that link', async () => {
    await show('site-1');
    expect(table().getByRole('link', { name: 'Changes' })).toHaveAttribute('href', '#changes/site/site-1&changes.baseline=bl-1');
  });

  it('a refused action names no internal permission', async () => {
    await show();
    fireEvent.click(rowAction('Run now'));
    expect(await screen.findByText(/Your role may not be allowed to change devices/)).toBeInTheDocument();
    await waitFor(() => expect(document.body.textContent).not.toMatch(/devices:write/));
  });
});

describe('NetworkBaselinesPanel: answers that come late', () => {
  const panel = (siteId: string | null) => (
    <NetworkBaselinesPanel currentOrgId="org-1" currentSiteId={siteId}
      siteOptions={[{ id: 'site-1', name: 'HQ' }, { id: 'site-2', name: 'Branch' }]} />
  );
  const gets = () => fetchMock.mock.calls.filter(([, init]) => !init?.method).map(([url]) => String(url));
  const hold = () => {
    const held: { answer: (response: Response) => void } = { answer: () => {} };
    return { held, promise: new Promise<Response>((resolve) => { held.answer = resolve; }) };
  };

  it('an answer from before a delete does not bring the baseline back', async () => {
    stored = [baseline(1), baseline(2)];
    await show();
    const old = res({ data: stored, pagination: { total: 2 } });
    const { held, promise } = hold();
    const route = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementationOnce(() => promise);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method !== 'DELETE') return route(url, init);
      stored = [baseline(2)];
      return res({ success: true });
    });
    fireEvent.click(rowAction('Delete'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^Delete/ }));
    await waitFor(() => expect(table().queryByText('10.0.1.0/24')).not.toBeInTheDocument());
    held.answer(old);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(table().queryByText('10.0.1.0/24')).not.toBeInTheDocument();
    expect(table().getByText('10.0.2.0/24')).toBeInTheDocument();
  });

  it('an answer for the old site does not land on the new one', async () => {
    const { held, promise } = hold();
    fetchMock.mockImplementationOnce(() => promise);
    const view = render(panel('site-1'));
    stored = [baseline(2, { siteId: 'site-2' })];
    view.rerender(panel('site-2'));
    await screen.findAllByText('10.0.2.0/24');
    held.answer(res({ data: [baseline(1)], pagination: { total: 1 } }));
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(screen.queryAllByText('10.0.1.0/24')).toHaveLength(0);
    expect(table().getByText('10.0.2.0/24')).toBeInTheDocument();
  });

  it('after an action it reads the site that is set now, and the form keeps it', async () => {
    const { held, promise } = hold();
    const route = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => (init?.method === 'POST' ? promise : route(url, init)));
    const view = render(panel('site-1'));
    await screen.findByTestId('responsive-table-desktop');
    fireEvent.change(screen.getByPlaceholderText('192.168.1.0/24'), { target: { value: '10.9.0.0/24' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Baseline' }));
    view.rerender(panel('site-2'));
    await waitFor(() => expect(gets().at(-1)).toContain('siteId=site-2'));
    const before = gets().length;
    held.answer(res({ id: 'bl-9' }));
    await waitFor(() => expect(gets().length).toBeGreaterThan(before));
    expect(gets().at(-1)).toContain('siteId=site-2');
    await waitFor(() => expect(screen.getByPlaceholderText('192.168.1.0/24')).toHaveValue(''));
    expect(screen.getByDisplayValue('Branch')).toBeInTheDocument();
  });
});
