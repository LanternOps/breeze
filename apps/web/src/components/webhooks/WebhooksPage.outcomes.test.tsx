import '../../lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
// The history draws each delivery also as a card for a phone: webhookDeliveries.shared.test.tsx.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { showToast } from '../shared/Toast';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';
import WebhooksPage from './WebhooksPage';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

const hook = (overrides: Record<string, unknown> = {}) => ({
  id: 'wh-1',
  orgId: 'org-1',
  name: 'Alert relay',
  url: 'https://hooks.example.com/alerts',
  events: ['alert.triggered'],
  headers: [],
  status: 'active',
  hasSecret: true,
  successCount: 0,
  failureCount: 0,
  ...overrides,
});
const failedDelivery = {
  id: 'd-1', webhookId: 'wh-1', orgId: 'org-1', status: 'failed', event: 'alert.triggered',
  responseStatus: 500, attempt: 5, createdAt: '2026-12-01T12:00:00.000Z',
};

let posts: Record<string, () => Promise<Response>>;
function serve(rows: unknown[], deliveries: unknown[] = [failedDelivery]) {
  posts = {};
  fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return (posts[url] ?? (() => json({}, 202)))();
    if (url.includes('/deliveries')) return json({ data: deliveries, pagination: { total: deliveries.length } });
    // Slow enough for the page to draw what it shows while it reads.
    return new Promise((resolve) => setTimeout(() => resolve(json({ data: rows })), 20));
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  vi.mocked(showToast).mockReset();
  window.location.hash = '';
});

describe('WebhooksPage says what a test really sends', () => {
  it('names the fixed message and does not promise the data of the event', async () => {
    serve([hook()]);
    render(<WebhooksPage />);
    const help = await screen.findByTestId('webhook-test-event-help');
    expect(help).toHaveTextContent(/same fixed test message/i);
    expect(help).toHaveTextContent('webhookId');
    expect(help).not.toHaveTextContent(/sample payload/i);
  });
});

describe('WebhooksPage on a disabled webhook', () => {
  it.each(['paused', 'failed'])('turns Test and Retry off for status %s and says why', async (status) => {
    serve([hook({ status })]);
    render(<WebhooksPage />);
    await screen.findByText('HTTP 500');
    for (const name of [/^test$/i, /^test webhook$/i, /^retry$/i]) {
      const button = screen.getByRole('button', { name });
      // The one in the list keeps the focus and says so itself.
      if (!button.hasAttribute('disabled')) expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button.closest('[title]')).toHaveAttribute('title', expect.stringMatching(/webhook is disabled/i));
    }
    expect(screen.getByTestId('webhook-inactive-note')).toHaveTextContent(/webhook is disabled/i);
  });

  it('leaves both on for an active webhook', async () => {
    serve([hook()]);
    render(<WebhooksPage />);
    await screen.findByText('HTTP 500');
    for (const name of [/^test$/i, /^test webhook$/i, /^retry$/i]) {
      expect(screen.getByRole('button', { name })).toBeEnabled();
      expect(screen.getByRole('button', { name })).not.toHaveAttribute('aria-disabled');
    }
    expect(screen.queryByTestId('webhook-inactive-note')).toBeNull();
  });
});

describe('WebhooksPage after an action', () => {
  it('sends one test from the details for two quick presses, and another once the first is done', async () => {
    serve([hook(), hook({ id: 'wh-2', name: 'Other relay' })]);
    const first = held<Response>();
    posts['/webhooks/wh-1/test'] = () => first.promise;
    render(<WebhooksPage />);
    await screen.findByText('HTTP 500');
    const tests = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/webhooks/wh-1/test').length;
    const button = () => screen.getByRole('button', { name: /^test webhook$/i });
    button().focus();
    fireEvent.click(button());
    fireEvent.click(button());
    expect(tests()).toBe(1);
    expectWaiting(button());
    // Another webhook is not held up by it.
    fireEvent.click(screen.getByText('Other relay'));
    await waitFor(() => expectReady(button()));
    fireEvent.click(screen.getAllByText('Alert relay')[0]!);
    await waitFor(() => expect(button()).toHaveAttribute('aria-disabled', 'true'));
    first.answer(await json({ error: 'Too many tests' }, 429));
    await waitFor(() => expectReady(button()));
    fireEvent.click(button());
    expect(tests()).toBe(2);
  });

  it('keeps the delivery history when a retry is refused, and says so once', async () => {
    serve([hook()]);
    posts['/webhooks/wh-1/retry/d-1'] = () => json({ error: 'Only failed deliveries can be retried' }, 400);
    render(<WebhooksPage />);
    await screen.findByText('HTTP 500');
    fireEvent.click(screen.getByRole('button', { name: /^retry$/i }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'Only failed deliveries can be retried' })
    ));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(screen.getByText('HTTP 500')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
  });

  it('keeps the search and the status filter when a webhook is tested', async () => {
    serve([hook(), hook({ id: 'wh-2', name: 'Other relay' })]);
    render(<WebhooksPage />);
    fireEvent.change(await screen.findByPlaceholderText('Search by name or URL'), { target: { value: 'Alert relay' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'active' } });
    // The history is read again last, after the list: both answers are in then.
    await screen.findByText('HTTP 500');
    const historyReads = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/webhooks/wh-1/deliveries')).length;
    const before = historyReads();
    fireEvent.click(screen.getByRole('button', { name: /^test$/i }));
    await waitFor(() => expect(historyReads()).toBeGreaterThan(before));
    await screen.findByText('HTTP 500');
    expect(screen.getByPlaceholderText('Search by name or URL')).toHaveValue('Alert relay');
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('active');
    expect(screen.queryByText('Other relay')).toBeNull();
  });

  it('reads the list with the owner filter that is set now, not the one from before the test', async () => {
    serve([hook(), hook({ id: 'wh-p', name: 'Partner relay', orgId: null, partnerId: 'p-1' })]);
    const base = fetchWithAuth.getMockImplementation()!;
    let finishTest!: () => void;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      url === '/webhooks/wh-1/test'
        ? new Promise((resolve) => { finishTest = () => resolve(json({}, 202)); })
        : base(url, init));
    render(<WebhooksPage />);
    await screen.findByText('HTTP 500');
    const listReads = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => /^\/webhooks(\?|$)/.test(url));
    fireEvent.click(screen.getAllByRole('button', { name: /^test$/i })[0]!);
    window.location.hash = 'webhooks?ownerScope=partner';
    fireEvent(window, new HashChangeEvent('hashchange'));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    finishTest();
    await waitFor(() => expect(listReads()).toHaveLength(3));
    expect(listReads()).toEqual([
      '/webhooks?page=1&limit=100',
      '/webhooks?page=1&limit=100&ownerScope=partner',
      '/webhooks?page=1&limit=100&ownerScope=partner',
    ]);
  });

  it('does not put the deliveries of a tested webhook under another one opened meanwhile', async () => {
    serve([hook(), hook({ id: 'wh-2', name: 'Other relay' })]);
    const base = fetchWithAuth.getMockImplementation()!;
    let finishTest!: () => void;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/webhooks/wh-1/test') return new Promise((resolve) => { finishTest = () => resolve(json({}, 202)); });
      if (url.startsWith('/webhooks/wh-2/deliveries')) return json({ data: [{ ...failedDelivery, id: 'd-2', responseStatus: 418 }], pagination: { total: 1 } });
      return base(url, init);
    });
    render(<WebhooksPage />);
    await screen.findByText('HTTP 500');
    const listReads = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/webhooks?')).length;
    fireEvent.click(screen.getAllByRole('button', { name: /^test$/i })[0]!);
    fireEvent.click(screen.getByText('Other relay'));
    await screen.findByText('HTTP 418');
    finishTest();
    await waitFor(() => expect(listReads()).toBe(2));
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^test$/i })[0]).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByText('HTTP 418')).toBeInTheDocument();
    expect(screen.queryByText('HTTP 500')).toBeNull();
  });
});

describe('WebhooksPage beside a wide history', () => {
  // jsdom has no layout. A grid column grows to its content unless it has
  // min-w-0, and then the page scrolls sideways instead of the table.
  it('lets both columns shrink, so that the table scrolls in its own box', async () => {
    serve([hook({ partnerId: 'p-1', orgId: null, url: `https://hooks.example.com/${'x'.repeat(120)}` })]);
    render(<WebhooksPage />);
    const box = (await screen.findByText('HTTP 500')).closest<HTMLElement>('.overflow-x-auto')!;
    expect(within(box).getByRole('columnheader', { name: 'Organization' })).toBeInTheDocument();
    const grid = box.closest<HTMLElement>('.grid')!;
    expect(grid.children).toHaveLength(2);
    for (const column of grid.children) expect(column).toHaveClass('min-w-0');
    // The list cuts the address; the details show all of it, on several lines.
    expect(within(grid).getByText(/^https:\/\/hooks/)).toHaveClass('break-words');
  });
});

describe('WebhooksPage with an empty history', () => {
  it('names the retention when the row still counts deliveries', async () => {
    serve([hook({ successCount: 12, failureCount: 1 })], []);
    render(<WebhooksPage />);
    const empty = await screen.findByTestId('webhook-deliveries-empty');
    expect(within(empty).getByText(/90 days/)).toBeInTheDocument();
    expect(screen.queryByText('No delivery attempts yet.')).toBeNull();
  });

  it('says none yet when nothing was ever delivered', async () => {
    serve([hook()], []);
    render(<WebhooksPage />);
    expect(await screen.findByText('No delivery attempts yet.')).toBeInTheDocument();
  });
});
