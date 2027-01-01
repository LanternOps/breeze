// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, replaceLocation } = vi.hoisted(() => ({
  api: {
    getInvoices: vi.fn(),
    getTickets: vi.fn(),
    getAssets: vi.fn(),
    getDevices: vi.fn(),
    getReportRuns: vi.fn(),
    getQuotes: vi.fn(),
    generateReport: vi.fn(),
    reportArtifactUrl: (id: string, format: string) => `/runs/${id}/${format}`,
  },
  replaceLocation: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ portalApi: api, publicApiPath: (p: string) => `/api/v1${p}` }));
vi.mock('@/lib/replaceLocation', () => ({ replaceLocation }));

import { InvoiceList } from './InvoiceList';
import { TicketList } from './TicketList';
import { AssetList } from './AssetList';
import { DeviceList } from './DeviceList';
import { ReportRunList } from './ReportRunList';
import { QuoteList } from './QuoteList';
import { PAGE_SIZE } from './usePagedList';

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are minimal stand-ins for five DTOs */
const today = new Date().toISOString().slice(0, 10);
const invoice = (n: number): any => ({
  id: `inv-${n}`, invoiceNumber: `Row ${n}`, title: null, status: 'sent', currencyCode: 'USD',
  issueDate: today, dueDate: null, total: '10.00', amountPaid: '0', balance: '10.00', depositDue: null,
});
const ticket = (n: number): any => ({
  id: `t-${n}`, ticketNumber: `T-${n}`, subject: `Row ${n}`, status: 'open', priority: 'normal',
  createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-08-02T00:00:00Z', sla: null,
});
const asset = (n: number): any => ({
  id: `a-${n}`, hostname: `h-${n}`, displayName: `Row ${n}`, osType: 'windows', status: 'online', lastSeenAt: null,
});
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const device = (n: number): any => ({
  ...asset(n), id: uuid(n), osVersion: '11', lastPatchAt: null, protection: 'protected', encryption: null,
  lastBackupAt: null, warrantyEndsAt: null,
});
const run = (n: number): any => ({
  id: `r-${n}`, reportId: 'rep', name: `Row ${n}`, type: 'executive_summary', status: 'completed',
  startedAt: null, completedAt: null, rowCount: 0, csvAvailable: false, createdAt: '2026-09-02T12:00:00.000Z',
});
const quote = (n: number): any => ({
  id: `q-${n}`, quoteNumber: `Row ${n}`, title: null, status: 'sent', currencyCode: 'USD',
  issueDate: null, expiryDate: null, total: '1.00',
});

/** Rows `from`..`to`, both included. */
const span = (make: (n: number) => any, from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => make(from + i));

interface ListCase {
  name: string;
  title: string;
  method: 'getInvoices' | 'getTickets' | 'getAssets' | 'getDevices' | 'getReportRuns';
  make: (n: number) => any;
  ui: (p: { rows: any[]; total?: number; error?: string }) => ReactElement;
  foot: string;
  /** The foot over a whole list of 2, over page 1 of 340. */
  whole: string;
  partial: string;
  failure: string;
}
const LISTS: ListCase[] = [
  {
    name: 'invoices', title: 'Invoices', method: 'getInvoices', make: invoice, foot: 'invoice-ledger-foot',
    ui: ({ rows, ...p }) => <InvoiceList invoices={rows} {...p} />,
    whole: 'Total outstanding$20.00', partial: 'Outstanding on this page$1,000.00',
    failure: "We couldn't load your invoices just now. Your IT team can help.",
  },
  {
    name: 'support', title: 'Support', method: 'getTickets', make: ticket, foot: 'ticket-ledger-foot',
    ui: ({ rows, ...p }) => <TicketList tickets={rows} {...p} />,
    whole: '2 open requests', partial: '100 open requests on this page',
    failure: "We couldn't load your requests just now. Your IT team can help.",
  },
  {
    name: 'equipment', title: 'Equipment', method: 'getAssets', make: asset, foot: 'asset-ledger-foot',
    ui: ({ rows, ...p }) => <AssetList assets={rows} {...p} />,
    whole: '2 items on file', partial: '340 items on file',
    failure: "We couldn't load your equipment just now. Your IT team can help.",
  },
  {
    name: 'devices', title: 'Devices', method: 'getDevices', make: device, foot: 'device-ledger-foot',
    ui: ({ rows, ...p }) => <DeviceList devices={rows} {...p} />,
    whole: 'All 2 devices online', partial: 'All 100 devices on this page online',
    failure: "We couldn't load your devices just now. Your IT team can help.",
  },
  {
    name: 'reports', title: 'Reports', method: 'getReportRuns', make: run, foot: 'report-ledger-foot',
    ui: ({ rows, ...p }) => <ReportRunList initialRuns={rows} timezone="UTC" {...p} />,
    whole: '2 reports available', partial: '340 reports available',
    failure: "We couldn't load your reports just now. Your IT team can help.",
  },
];

const count = () => screen.getByTestId('portal-pager-count').textContent;
const next = () => screen.getByTestId('portal-pager-next');
const prev = () => screen.getByTestId('portal-pager-prev');

/** Answers any page of a list of `total` rows, like the API does. */
function serve(c: ListCase, total: number) {
  api[c.method].mockImplementation(async ({ page, limit }: { page: number; limit: number }) => ({
    statusCode: 200,
    data: span(c.make, (page - 1) * limit + 1, Math.min(total, page * limit)),
    pagination: { page, limit, total },
  }));
}

beforeEach(() => {
  for (const f of Object.values(api)) if (vi.isMockFunction(f)) f.mockReset();
  replaceLocation.mockReset();
  window.history.replaceState(null, '', '/');
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

describe.each(LISTS)('$name: a list longer than one page', (c) => {
  it('says which rows these are and how many there are', () => {
    render(c.ui({ rows: span(c.make, 1, 100), total: 340 }));
    expect(count()).toBe('1 to 100 of 340');
    expect(prev()).toBeDisabled();
    expect(next()).toBeEnabled();
  });

  it('makes no statement about the whole list from one page of it', () => {
    render(c.ui({ rows: span(c.make, 1, 100), total: 340 }));
    expect(screen.getByTestId(c.foot).textContent).toBe(c.partial);
  });

  it('speaks of the whole list, without paging, when it holds all of it', () => {
    render(c.ui({ rows: span(c.make, 1, 2), total: 2 }));
    expect(screen.getByTestId(c.foot).textContent).toBe(c.whole);
    expect(screen.queryByTestId('portal-pager')).toBeNull();
  });

  it('Next shows the next rows, puts the page in the address and moves the reader to them', async () => {
    serve(c, 220);
    render(c.ui({ rows: span(c.make, 1, 100), total: 220 }));
    fireEvent.click(next());
    await screen.findByText('Row 101');
    expect(screen.queryByText('Row 100')).toBeNull();
    expect(count()).toBe('101 to 200 of 220');
    expect(window.location.hash).toBe('#page=2');
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toBe(`${c.title}, page 2 of 3`));

    fireEvent.click(next());
    await screen.findByText('Row 220');
    expect(count()).toBe('201 to 220 of 220');
    expect(next()).toBeDisabled();

    fireEvent.click(prev());
    await screen.findByText('Row 101');
    fireEvent.click(prev());
    await screen.findByText('Row 1');
    expect(window.location.hash).toBe('');
  });

  it('opens on the page named by the address, without taking the focus', async () => {
    window.history.replaceState(null, '', '/#page=3');
    serve(c, 220);
    render(c.ui({ rows: span(c.make, 1, 100), total: 220 }));
    await screen.findByText('Row 201');
    expect(count()).toBe('201 to 220 of 220');
    expect(document.activeElement).toBe(document.body);
  });

  it('a failed page says so in plain words and Try again loads that page', async () => {
    api[c.method].mockResolvedValueOnce({ statusCode: 500, error: 'Internal Server Error' });
    render(c.ui({ rows: span(c.make, 1, 100), total: 220 }));
    fireEvent.click(next());
    const retry = await screen.findByTestId('portal-load-retry');
    expect(screen.getByRole('alert').textContent).toBe(c.failure);
    expect(screen.queryByText('Row 1')).toBeNull();
    expect(prev()).toBeEnabled();
    serve(c, 220);
    fireEvent.click(retry);
    await screen.findByText('Row 101');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe.each(LISTS)('$name: a list that could not load', (c) => {
  it('keeps the title, hides the server message, and is never called empty', () => {
    render(c.ui({ rows: [], error: 'Internal Server Error' }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(c.title);
    expect(screen.getByRole('alert').textContent).toBe(c.failure);
    expect(document.body.textContent).not.toContain('Internal Server Error');
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
  });

  it('Try again loads the list; a second click while waiting asks only once', async () => {
    let answer!: (v: unknown) => void;
    api[c.method].mockReturnValueOnce(new Promise((r) => { answer = r; }));
    render(c.ui({ rows: [], error: 'Network error' }));
    const retry = screen.getByRole('button', { name: 'Try again' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(api[c.method]).toHaveBeenCalledTimes(1);
    await act(async () => answer({
      statusCode: 200, data: [c.make(1), c.make(2)], pagination: { page: 1, limit: 100, total: 2 },
    }));
    expect(screen.getByText('Row 1')).toBeTruthy();
    expect(screen.getByTestId(c.foot).textContent).toBe(c.whole);
  });
});

describe('customers with 51 to 100 rows keep the statements about all of them', () => {
  /** What the server hands over as the first page. */
  const firstPage = (rows: any[]) => rows.slice(0, PAGE_SIZE);

  it('counts an open request that stands behind 59 closed ones', () => {
    const rows = [...span(ticket, 1, 59).map((t) => ({ ...t, status: 'closed' })), ticket(60)];
    render(<TicketList tickets={firstPage(rows)} total={60} />);
    expect(screen.getByTestId('ticket-ledger-foot').textContent).toBe('1 open request');
    expect(screen.queryByTestId('portal-pager')).toBeNull();
  });

  it('shows the total outstanding and the month chart over 60 invoices', () => {
    render(<InvoiceList invoices={firstPage(span(invoice, 1, 60))} total={60} />);
    expect(screen.getByTestId('invoice-ledger-foot').textContent).toBe('Total outstanding$600.00');
    expect(screen.getByTestId('portal-billed-by-month')).toBeTruthy();
  });
});

// The machinery is shared, so its corners are checked once.
describe('paging corners', () => {
  const c = LISTS[0];

  it('a page past the end goes to the last page', async () => {
    window.history.replaceState(null, '', '/#page=99');
    serve(c, 220);
    render(c.ui({ rows: span(c.make, 1, 100), total: 220 }));
    await screen.findByText('Row 201');
    expect(window.location.hash).toBe('#page=3');
  });

  it('does not ask forever when the last page comes back empty', async () => {
    api.getInvoices.mockResolvedValue({ statusCode: 200, data: [], pagination: { page: 2, limit: 100, total: 160 } });
    render(c.ui({ rows: span(c.make, 1, 100), total: 160 }));
    fireEvent.click(next());
    // Rows exist by the server's own count, so this is a failure, never "no invoices".
    expect((await screen.findByRole('alert')).textContent).toBe(c.failure);
    expect(api.getInvoices).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('No invoices')).toBeNull();
  });

  it('ignores an address that names no page', () => {
    window.history.replaceState(null, '', '/#page=-1');
    render(c.ui({ rows: span(c.make, 1, 100), total: 220 }));
    expect(api.getInvoices).not.toHaveBeenCalled();
  });

  it('two clicks on Next go one page on', async () => {
    serve(c, 340);
    render(c.ui({ rows: span(c.make, 1, 100), total: 340 }));
    fireEvent.click(next());
    fireEvent.click(next());
    await screen.findByText('Row 101');
    expect(api.getInvoices).toHaveBeenCalledTimes(1);
  });

  it('an answer that arrives after the list is gone leaves the address alone', async () => {
    let answer!: (v: unknown) => void;
    api.getInvoices.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const view = render(c.ui({ rows: span(c.make, 1, 100), total: 340 }));
    fireEvent.click(next());
    view.unmount();
    window.history.replaceState(null, '', '/other');
    await act(async () => answer({ statusCode: 200, data: [], pagination: { page: 2, limit: 100, total: 20 } }));
    expect(window.location.pathname + window.location.hash).toBe('/other');
    expect(api.getInvoices).toHaveBeenCalledTimes(1);
  });

  it('an ended session is not called a failed load: the login page is on its way', async () => {
    api.getInvoices.mockResolvedValue({ statusCode: 401, error: 'Session expired' });
    render(c.ui({ rows: span(c.make, 1, 100), total: 220 }));
    fireEvent.click(next());
    await act(async () => { await Promise.resolve(); });
    expect(api.getInvoices).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Row 1')).toBeTruthy();
  });

  it('names no number of pages it does not know', () => {
    window.history.replaceState(null, '', '/#page=3');
    api.getInvoices.mockResolvedValue({ statusCode: 500, error: 'x' });
    render(c.ui({ rows: [], error: 'x' }));
    return waitFor(() => {
      expect(screen.getByTestId('portal-pager').textContent).toContain('Page 3');
      expect(screen.getByTestId('portal-pager').textContent).not.toContain('of 1');
    });
  });

  // The API lets a browser keep these answers for 15 s and reuse them for 90 more:
  // an invoice paid a moment ago would still be listed as owed.
  it.each(LISTS)('$name: asks past the browser cache', async (list) => {
    serve(list, 220);
    render(list.ui({ rows: span(list.make, 1, 100), total: 220 }));
    fireEvent.click(next());
    await screen.findByText('Row 101');
    expect(api[list.method].mock.calls[0][1]).toEqual({ headers: { 'If-None-Match': '""' } });
  });

  // The API's CORS list does not allow the header, so each page would fail.
  it('leaves that header out where the API can stand on another origin', async () => {
    vi.stubEnv('PUBLIC_API_URL', 'http://localhost:3001');
    vi.resetModules();
    try {
      expect((await import('./usePagedList')).PAST_CACHE).toEqual({});
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  // The view-transition router ignores "back" to an entry whose state is null.
  it("keeps the router's history state, so Back from an invoice still works", async () => {
    window.history.replaceState({ index: 4, scrollX: 0, scrollY: 0 }, '', '/');
    serve(c, 220);
    render(c.ui({ rows: span(c.make, 1, 100), total: 220 }));
    fireEvent.click(next());
    await screen.findByText('Row 101');
    expect(window.history.state).toMatchObject({ index: 4 });
  });

  it('asks the server for the page again when the list was switched off meanwhile', async () => {
    api.getTickets.mockResolvedValue({ statusCode: 403, code: 'PORTAL_TICKETS_DISABLED', error: 'x' });
    render(LISTS[1].ui({ rows: span(ticket, 1, 100), total: 220 }));
    fireEvent.click(next());
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledWith('/'));
  });
});

describe('invoices: sums over part of the list', () => {
  it('draws "billed by month" only over all invoices', () => {
    const view = render(<InvoiceList invoices={span(invoice, 1, 2)} total={2} />);
    expect(screen.getByTestId('portal-billed-by-month')).toBeTruthy();
    view.unmount();
    render(<InvoiceList invoices={span(invoice, 1, 100)} total={340} />);
    expect(screen.queryByTestId('portal-billed-by-month')).toBeNull();
  });

  it('does not call the account settled because one page is', () => {
    const paid = span(invoice, 1, 100).map((i) => ({ ...i, status: 'paid', balance: '0.00' }));
    render(<InvoiceList invoices={paid} total={340} />);
    const foot = screen.getByTestId('invoice-ledger-foot').textContent;
    expect(foot).toContain('Nothing outstanding on this page');
    expect(foot).not.toContain('All settled');
  });
});

describe('devices: a link to one device', () => {
  it('finds the device on a later page and marks it', async () => {
    const c = LISTS[3];
    window.history.replaceState(null, '', `/#${uuid(210)}`);
    serve(c, 220);
    render(c.ui({ rows: span(device, 1, 100), total: 220 }));
    await screen.findByText('Row 210');
    expect(count()).toBe('201 to 220 of 220');
    await waitFor(() =>
      expect(screen.getByTestId(`portal-device-${uuid(210)}`).className).toContain('ring-primary'));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('finds a device that has moved up to the first page since', async () => {
    const c = LISTS[3];
    window.history.replaceState(null, '', `/#${uuid(1)}`);
    serve(c, 220);
    render(c.ui({ rows: span(device, 2, 101), total: 220 }));
    await waitFor(() =>
      expect(screen.getByTestId(`portal-device-${uuid(1)}`).className).toContain('ring-primary'));
  });

  const c = LISTS[3];
  const notice = () => screen.getByTestId('portal-device-search').textContent;
  const open = (id: string) => {
    window.history.replaceState({ index: 4 }, '', `/?a=1#${id}`);
    return render(c.ui({ rows: span(device, 1, 100), total: 220 }));
  };

  it('says so while it looks, and no longer once the device is there', async () => {
    let answer!: (v: unknown) => void;
    api.getDevices.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    open(uuid(210));
    await waitFor(() => expect(notice()).toBe('Looking for this device…'));
    expect(screen.getByTestId('portal-device-search')).toHaveAttribute('role', 'status');
    serve(c, 220);
    await act(async () => answer({ statusCode: 200, data: span(device, 1, 100), pagination: { total: 220 } }));
    await screen.findByText('Row 210');
    expect(notice()).toBe('');
  });

  it('Next ends the search: its answer does not replace the page asked for', async () => {
    let answer!: (v: unknown) => void;
    api.getDevices.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    open(uuid(210));
    await waitFor(() => expect(notice()).toBe('Looking for this device…'));
    expect(next()).toBeEnabled();
    serve(c, 220);
    fireEvent.click(next());
    await screen.findByText('Row 101');
    expect(notice()).toBe('');
    expect(window.location.hash).toBe('#page=2');
    await act(async () => answer({ statusCode: 200, data: [device(210)], pagination: { total: 220 } }));
    expect(screen.getByText('Row 101')).toBeTruthy();
    expect(screen.queryByText('Row 210')).toBeNull();
    expect(notice()).toBe('');
    expect(api.getDevices).toHaveBeenCalledTimes(2);
  });

  it('says that no page has it, keeps the list, and a reload does not look again', async () => {
    serve(c, 220);
    const view = open(uuid(999));
    await waitFor(() => expect(notice()).toBe("We couldn't find this device in your list. Your IT team can help."));
    expect(api.getDevices).toHaveBeenCalledTimes(3);
    expect(screen.getByText('Row 1')).toBeTruthy();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?a=1');
    expect(window.history.state).toEqual({ index: 4 });

    view.unmount();
    render(c.ui({ rows: span(device, 1, 100), total: 220 }));
    expect(notice()).toBe('');
    expect(api.getDevices).toHaveBeenCalledTimes(3);
  });

  it('a page that did not load is not "not found": the address keeps the device', async () => {
    api.getDevices.mockResolvedValue({ statusCode: 500, error: 'Internal Server Error' });
    open(uuid(210));
    await waitFor(() =>
      expect(notice()).toBe("We couldn't look for this device just now. Reload the page to try again."));
    expect(screen.getByText('Row 1')).toBeTruthy();
    expect(window.location.hash).toBe(`#${uuid(210)}`);
  });

  it('does not look through a list that did not load', () => {
    window.history.replaceState(null, '', `/#${uuid(210)}`);
    render(c.ui({ rows: [], error: 'x' }));
    expect(api.getDevices).not.toHaveBeenCalled();
    expect(notice()).toBe('');
    expect(screen.getByRole('alert').textContent).toBe(c.failure);
  });
});

describe('relative times do not read the clock before the page is live', () => {
  it.each([
    ['support', () => <TicketList tickets={[{ ...ticket(1), updatedAt: new Date().toISOString() }]} />],
    ['equipment', () => <AssetList assets={[{ ...asset(1), lastSeenAt: new Date().toISOString() }]} />],
  ])('%s', (_name, ui) => {
    expect(renderToString(ui())).not.toContain('Just now');
    render(ui());
    expect(screen.getByText(/Just now/)).toBeTruthy();
  });
});

describe('proposals', () => {
  const full = { page: 1, limit: 200, total: 200 };

  it('pages through the rows the server sent without asking again', async () => {
    render(<QuoteList quotes={span(quote, 1, 120)} pagination={{ ...full, total: 120 }} />);
    expect(count()).toBe('1 to 100 of 120');
    fireEvent.click(next());
    await screen.findByText('Row 101');
    expect(window.location.hash).toBe('#page=2');
    expect(screen.getByTestId('quote-ledger-foot').textContent).toBe('120 proposals awaiting your review');
    expect(screen.queryByTestId('quote-list-more')).toBeNull();
    expect(api.getQuotes).not.toHaveBeenCalled();
  });

  it('says that more may exist when the server sent as many as it ever sends', () => {
    render(<QuoteList quotes={span(quote, 1, 200)} pagination={full} />);
    expect(count()).toBe('1 to 100 of the 200 newest');
    expect(screen.getByTestId('quote-list-more').textContent).toBe(
      'There may be older proposals than the 200 listed here. Your IT team can send them to you.',
    );
    expect(screen.getByTestId('quote-ledger-foot').textContent).toBe(
      '200 of the 200 newest proposals awaiting your review',
    );
  });

  it('uses the real number once the server sends one', () => {
    render(<QuoteList quotes={span(quote, 1, 100)} pagination={{ page: 1, limit: 100, total: 340 }} />);
    expect(screen.getByTestId('quote-list-more').textContent).toBe(
      'These are the 100 newest of your 340 proposals. Your IT team can send you the older ones.',
    );
  });

  it('keeps its title when it could not load, and Try again loads it', async () => {
    api.getQuotes.mockResolvedValue({ statusCode: 200, data: [quote(1)], pagination: { ...full, total: 1 } });
    render(<QuoteList quotes={[]} error="Internal Server Error" />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Proposals');
    expect(screen.getByRole('alert').textContent).toBe(
      "We couldn't load your proposals just now. Your IT team can help.",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Row 1');
  });
});

describe('reports: creating one', () => {
  it.each([
    [{ statusCode: 500, error: 'Internal Server Error' }],
    [{ statusCode: 404, error: 'Portal report definition not found' }],
    [{ error: 'Network error' }],
  ])('answers %o in plain words', async (answer) => {
    api.generateReport.mockResolvedValue(answer);
    render(<ReportRunList initialRuns={[run(1)]} total={1} timezone="UTC" />);
    fireEvent.click(screen.getByTestId('portal-reports-generate-executive'));
    expect((await screen.findByRole('alert')).textContent).toBe(
      "We couldn't create your report just now. Try again in a moment. If it keeps happening, your IT team can help.",
    );
    expect(screen.getByText('Row 1')).toBeTruthy();
  });

  it('an answer for an older page does not replace the list read after creating a report', async () => {
    const c = LISTS[4];
    let late!: (v: unknown) => void;
    api.getReportRuns.mockReturnValueOnce(new Promise((r) => { late = r; }));
    render(c.ui({ rows: span(run, 1, 100), total: 220 }));
    fireEvent.click(next());
    serve(c, 220);
    api.generateReport.mockResolvedValue({ data: run(1) });
    fireEvent.click(screen.getByTestId('portal-reports-generate-executive'));
    await waitFor(() => expect(next()).toBeEnabled());
    await act(async () => late({ statusCode: 200, data: [run(101)], pagination: { page: 2, limit: 100, total: 220 } }));
    expect(screen.getByText('Row 1')).toBeTruthy();
    expect(screen.queryByText('Row 101')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('returns to the first page, where the new report stands', async () => {
    const c = LISTS[4];
    window.history.replaceState(null, '', '/#page=2');
    serve(c, 220);
    render(c.ui({ rows: span(run, 1, 100), total: 220 }));
    await screen.findByText('Row 101');
    api.generateReport.mockResolvedValue({ data: run(1) });
    fireEvent.click(screen.getByTestId('portal-reports-generate-executive'));
    await screen.findByText('Row 1');
    expect(window.location.hash).toBe('');
  });

  it.each([
    [{ statusCode: 401, error: 'Session expired' }, 0],
    [{ statusCode: 403, code: 'PORTAL_REPORTS_DISABLED', error: 'x' }, 1],
  ])('%o is no failure to create: the reader leaves the page', async (answer, reloads) => {
    api.generateReport.mockResolvedValue(answer);
    render(<ReportRunList initialRuns={[run(1)]} total={1} timezone="UTC" />);
    fireEvent.click(screen.getByTestId('portal-reports-generate-executive'));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(replaceLocation).toHaveBeenCalledTimes(reloads);
  });

  it('keeps the list and adds the new report when the list cannot be read again', async () => {
    api.generateReport.mockResolvedValue({ data: run(9) });
    api.getReportRuns.mockResolvedValue({ statusCode: 500, error: 'x' });
    render(<ReportRunList initialRuns={[run(1)]} total={1} timezone="UTC" />);
    fireEvent.click(screen.getByTestId('portal-reports-generate-executive'));
    await screen.findByText('Row 9');
    expect(screen.getByText('Row 1')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not show one new report as the whole list when the list never loaded', async () => {
    api.generateReport.mockResolvedValue({ data: run(9) });
    api.getReportRuns.mockResolvedValue({ statusCode: 500, error: 'x' });
    render(<ReportRunList initialRuns={[]} timezone="UTC" error="x" />);
    fireEvent.click(screen.getByTestId('portal-reports-generate-executive'));
    await waitFor(() => expect(screen.getByTestId('portal-reports-status').textContent).toBe('Your report is ready.'));
    expect(screen.getByRole('alert').textContent).toBe(LISTS[4].failure);
    expect(screen.queryByTestId('report-ledger-foot')).toBeNull();
  });
});
