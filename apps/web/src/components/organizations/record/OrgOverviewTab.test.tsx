import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { encodeAlertsHash, parseAlertsHash } from '@/components/alerts/alertsHash';
import {
  activeContractsHash,
  awaitingCustomerTicketsHash,
  devicesInStateHash,
  openAlertsHash,
  overdueInvoicesHash,
} from '@/lib/orgLinks';
import OrgOverviewTab from './OrgOverviewTab';
import type { OrgFetch, OrgSummary } from './orgRecordFetch';
import type { ServiceManagementMode } from './orgRecordTabs';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const FEED_GRANTS = ['audit:read', 'alerts:read', 'contracts:read'];
const granted = new Set<string>(['devices:read', 'topology:read', ...FEED_GRANTS]);
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
const applyOrgSwitch = vi.fn(async () => undefined);
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: (...a: unknown[]) => applyOrgSwitch(...(a as [])) }));

const ORG_ID = 'org-record-1';

const BASE_SUMMARY: OrgSummary = {
  orgId: ORG_ID,
  sites: { count: 2 },
  lastActivityAt: null,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** What `GET /invoices/totals` answers: the open balances, one entry for each currency. */
const invoiceTotals = (outstanding: Array<{ currencyCode: string; amount: string }>, fallbackCurrencyCode: string | null = 'USD') =>
  json({ data: { totalCount: outstanding.length, openCount: outstanding.length, overdueCount: 0, draftCount: 0, outstanding, fallbackCurrencyCode } });

/** Routes by path fragment so each feed can succeed or fail independently. */
function fetchFor(handlers: {
  activity?: () => Response | Promise<Response>;
  alerts?: () => Response | Promise<Response>;
  invoiceTotals?: () => Response | Promise<Response>;
}): OrgFetch {
  return vi.fn(async (path: string) => {
    if (path.startsWith('/invoices/totals')) return (handlers.invoiceTotals ?? (() => invoiceTotals([])))();
    if (path.includes('/audit-logs')) return (handlers.activity ?? (() => json({ logs: [] })))();
    if (path.includes('/alerts')) return (handlers.alerts ?? (() => json({ data: [] })))();
    return json({});
  }) as unknown as OrgFetch;
}

function renderTab(
  summary: OrgSummary | null,
  orgFetch: OrgFetch,
  summaryFailed = false,
  mode?: ServiceManagementMode,
) {
  return render(
    <OrgOverviewTab orgId={ORG_ID} orgFetch={orgFetch} summary={summary} summaryFailed={summaryFailed} mode={mode} />,
  );
}

beforeEach(() => {
  FEED_GRANTS.forEach((grant) => granted.add(grant));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OrgOverviewTab — fleet strip (#9020)', () => {
  it('renders the fleet strip as the first thing on the tab, ahead of the account row and feeds', async () => {
    renderTab(
      {
        ...BASE_SUMMARY,
        devices: { total: 10, online: 7, offline: 3 },
        contacts: { count: 4, primary: null },
      },
      fetchFor({}),
    );
    const fleet = await screen.findByTestId('org-overview-fleet');
    const account = screen.getByTestId('org-overview-account');
    const alertsFeed = screen.getByTestId('org-overview-critical-alerts');
    // DOCUMENT_POSITION_FOLLOWING: the argument node comes after the receiver.
    expect(fleet.compareDocumentPosition(account) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(account.compareDocumentPosition(alertsFeed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(fleet).getByTestId('org-overview-stat-devices')).toBeTruthy();
  });

  it('shows online / offline / total once each — the devices number is not repeated', async () => {
    renderTab({ ...BASE_SUMMARY, devices: { total: 10, online: 7, offline: 3 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-devices');
    expect(within(stat).getByTestId('org-overview-stat-devices-online').textContent).toContain('7');
    expect(within(stat).getByTestId('org-overview-stat-devices-offline').textContent).toContain('3');
    expect(within(stat).getByTestId('org-overview-stat-devices-total').textContent).toContain('10');
    // The total appears exactly once — not as a headline AND inside a sub-line.
    expect(stat.textContent?.match(/10/g)?.length).toBe(1);
  });

  it('reads "All online" — not a big 0 offline — when nothing is offline', async () => {
    renderTab({ ...BASE_SUMMARY, devices: { total: 4, online: 4, offline: 0 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-devices');
    expect(stat.textContent).toContain('All online');
    expect(within(stat).queryByTestId('org-overview-stat-devices-offline')).toBeNull();
  });

  it('reads "No devices" for an org with no enrolled devices', async () => {
    renderTab({ ...BASE_SUMMARY, devices: { total: 0, online: 0, offline: 0 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-devices');
    expect(stat.textContent).toContain('No devices');
    expect(stat.textContent).not.toMatch(/\d/);
  });

  it('breaks open alerts down by severity, colouring only the non-zero severe counts', async () => {
    renderTab({ ...BASE_SUMMARY, alerts: { open: 5, critical: 2, high: 1 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-alerts');
    const critical = within(stat).getByTestId('org-overview-stat-alerts-critical');
    const high = within(stat).getByTestId('org-overview-stat-alerts-high');
    const other = within(stat).getByTestId('org-overview-stat-alerts-other');
    expect(critical.textContent).toContain('2');
    expect(high.textContent).toContain('1');
    // Other = open − critical − high.
    expect(other.textContent).toContain('2');
    expect(critical.querySelector('.text-destructive')).toBeTruthy();
    expect(high.querySelector('.text-warning-strong')).toBeTruthy();
    expect(other.querySelector('.text-destructive, .text-warning-strong')).toBeNull();
  });

  it('omits a zero severity rather than printing a big 0', async () => {
    renderTab({ ...BASE_SUMMARY, alerts: { open: 3, critical: 0, high: 0 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-alerts');
    expect(within(stat).queryByTestId('org-overview-stat-alerts-critical')).toBeNull();
    expect(within(stat).queryByTestId('org-overview-stat-alerts-high')).toBeNull();
    expect(within(stat).getByTestId('org-overview-stat-alerts-other').textContent).toContain('3');
  });

  it('reads "No open alerts" and "No open tickets" in muted text for a quiet org', async () => {
    renderTab(
      { ...BASE_SUMMARY, alerts: { open: 0, critical: 0, high: 0 }, tickets: { open: 0, awaitingCustomer: 0 } },
      fetchFor({}),
    );
    const alertsStat = await screen.findByTestId('org-overview-stat-alerts');
    const ticketsStat = screen.getByTestId('org-overview-stat-tickets');
    expect(alertsStat.textContent).toContain('No open alerts');
    expect(ticketsStat.textContent).toContain('No open tickets');
    expect(alertsStat.textContent).not.toMatch(/\d/);
    expect(ticketsStat.textContent).not.toMatch(/\d/);
    expect(alertsStat.querySelector('.text-destructive, .text-warning-strong')).toBeNull();
  });

  it('shows open tickets with the awaiting-customer count', async () => {
    renderTab({ ...BASE_SUMMARY, tickets: { open: 3, awaitingCustomer: 1 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-tickets');
    expect(within(stat).getByTestId('org-overview-stat-tickets-open').textContent).toContain('3');
    expect(within(stat).getByTestId('org-overview-stat-tickets-awaiting').textContent).toContain('1');
  });

  const EVERY_FIGURE: OrgSummary = {
    ...BASE_SUMMARY,
    devices: { total: 12, online: 7, offline: 1, maintenance: 1, quarantined: 1, updating: 1, pending: 1 },
    alerts: { open: 5, critical: 2, high: 1 },
    tickets: { open: 3, awaitingCustomer: 1 },
  };
  const linkOf = (testId: string) => {
    const el = screen.getByTestId(testId);
    expect(el.tagName).toBe('A');
    return el.getAttribute('href')!;
  };

  it('a press on a number of the strip opens exactly the devices or tickets it counts', async () => {
    renderTab(EVERY_FIGURE, fetchFor({}));
    await screen.findByTestId('org-overview-stat-devices');
    expect(linkOf('org-overview-stat-devices-link')).toBe('#devices');
    expect(linkOf('org-overview-stat-devices-total')).toBe('#devices');
    for (const state of ['online', 'offline', 'maintenance', 'quarantined', 'updating', 'pending'] as const) {
      expect(linkOf(`org-overview-stat-devices-${state}`)).toBe(devicesInStateHash(state));
    }
    expect(linkOf('org-overview-stat-tickets-link')).toBe('#tickets');
    expect(linkOf('org-overview-stat-tickets-open')).toBe('#tickets');
    expect(linkOf('org-overview-stat-tickets-awaiting')).toBe(awaitingCustomerTicketsHash());
  });

  it.each([
    ['link', undefined],
    ['critical', ['critical']],
    ['high', ['high']],
    // "Other" is what is neither critical nor high.
    ['other', ['medium', 'low', 'info']],
  ] as const)('Open alerts, %s: the link asks for open alerts only, and a click switches to this organization first', async (part, severity) => {
    renderTab(EVERY_FIGURE, fetchFor({}));
    await screen.findByTestId('org-overview-stat-alerts');
    const hash = openAlertsHash(severity && [...severity]);
    expect(linkOf(`org-overview-stat-alerts-${part}`)).toBe(`/alerts?orgId=${ORG_ID}${hash}`);
    applyOrgSwitch.mockClear();
    fireEvent.click(screen.getByTestId(`org-overview-stat-alerts-${part}`));
    expect(applyOrgSwitch).toHaveBeenCalledWith(ORG_ID, expect.any(String), `/alerts${hash}`);
  });

  it('puts no link into another link, and names each number with its words', async () => {
    renderTab(EVERY_FIGURE, fetchFor({}));
    const fleet = await screen.findByTestId('org-overview-fleet');
    expect(fleet.querySelector('a a')).toBeNull();
    expect(within(fleet).getByRole('link', { name: '7 Online' })).toBeTruthy();
    expect(within(fleet).getByRole('link', { name: '2 Critical' })).toBeTruthy();
    expect(within(fleet).getByRole('group', { name: 'Open alerts' })).toBeTruthy();
  });

  it('a press on a number moves the page to its rows', async () => {
    window.location.hash = '';
    renderTab(EVERY_FIGURE, fetchFor({}));
    fireEvent.click(await screen.findByTestId('org-overview-stat-devices-offline'));
    expect(window.location.hash).toBe(devicesInStateHash('offline'));
    window.location.hash = '';
  });

  it('shows the numbers of a tab that this user cannot open as plain text', async () => {
    render(
      <OrgOverviewTab orgId={ORG_ID} orgFetch={fetchFor({})} summary={EVERY_FIGURE} summaryFailed={false} tabs={['overview']} />,
    );
    const devices = await screen.findByTestId('org-overview-stat-devices');
    expect(devices.querySelector('a')).toBeNull();
    expect(screen.getByTestId('org-overview-stat-tickets').querySelector('a')).toBeNull();
    expect(screen.getByTestId('org-overview-stat-devices-online')).toHaveTextContent('7');
  });

  it('omits the Online metric — no big 0 — when every device is offline', async () => {
    renderTab({ ...BASE_SUMMARY, devices: { total: 5, online: 0, offline: 5 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-devices');
    expect(within(stat).queryByTestId('org-overview-stat-devices-online')).toBeNull();
    expect(within(stat).getByTestId('org-overview-stat-devices-offline').textContent).toContain('5');
    expect(within(stat).getByTestId('org-overview-stat-devices-total').textContent).toContain('5');
    expect(stat.textContent).not.toContain('All online');
  });

  it('shows only the awaiting-customer count when no ticket is open on our side', async () => {
    renderTab({ ...BASE_SUMMARY, tickets: { open: 0, awaitingCustomer: 2 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-tickets');
    expect(within(stat).queryByTestId('org-overview-stat-tickets-open')).toBeNull();
    expect(within(stat).getByTestId('org-overview-stat-tickets-awaiting').textContent).toContain('2');
    expect(stat.textContent).not.toContain('No open tickets');
  });
});

describe('OrgOverviewTab — account row (#9020)', () => {
  const ACCOUNT_SUMMARY: OrgSummary = {
    ...BASE_SUMMARY,
    contracts: { active: 2, nextRenewalAt: '2026-12-01T00:00:00.000Z' },
    invoices: { outstanding: '0.00', currencyCode: 'USD', nextDueAt: null, overdueCount: 0 },
    contacts: { count: 4, primary: null },
    portalUsers: { count: 6 },
  };

  it('renders contracts, outstanding invoices, contacts and portal users as one compact row', async () => {
    renderTab(ACCOUNT_SUMMARY, fetchFor({}));
    const account = await screen.findByTestId('org-overview-account');
    expect(within(account).getByTestId('org-overview-stat-contracts').textContent).toContain('2');
    const invoices = within(account).getByTestId('org-overview-stat-invoices');
    expect(invoices.textContent).toContain('Outstanding invoices');
    expect(invoices.textContent).toContain('$0.00');
    expect(invoices.textContent).toContain('Nothing due');
    expect(within(account).getByTestId('org-overview-stat-contacts').textContent).toContain('4');
    expect(within(account).getByTestId('org-overview-stat-portalUsers').textContent).toContain('6');
  });

  it('shows the renewal and the due date on their own day west of UTC', async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      renderTab({
        ...ACCOUNT_SUMMARY,
        invoices: { outstanding: '10.00', currencyCode: 'USD', nextDueAt: '2026-10-01', overdueCount: 0 },
      }, fetchFor({}));
      expect((await screen.findByTestId('org-overview-stat-contracts')).textContent).toContain('12/1/2026');
      expect(screen.getByTestId('org-overview-stat-invoices').textContent).toContain('10/1/2026');
    } finally {
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });

  it('links each account stat to its tab (portal users to org settings, which own them)', async () => {
    renderTab(ACCOUNT_SUMMARY, fetchFor({}));
    await screen.findByTestId('org-overview-account');
    // The number is of the active contracts only.
    expect(screen.getByTestId('org-overview-stat-contracts')).toHaveAttribute('href', activeContractsHash());
    expect(screen.getByTestId('org-overview-stat-invoices')).toHaveAttribute('href', '#billing');
    expect(screen.getByTestId('org-overview-stat-contacts')).toHaveAttribute('href', '#contacts');
    expect(screen.getByTestId('org-overview-stat-portalUsers')).toHaveAttribute(
      'href',
      `/settings/organizations/${ORG_ID}#portal`,
    );
  });

  const invoicesSummary = (outstanding: string): OrgSummary => ({
    ...BASE_SUMMARY,
    invoices: { outstanding, currencyCode: 'USD', nextDueAt: null, overdueCount: 0 },
  });

  it('shows one outstanding amount for each currency, never their sum', async () => {
    const orgFetch = fetchFor({
      invoiceTotals: () => invoiceTotals([{ currencyCode: 'USD', amount: '1250.50' }, { currencyCode: 'EUR', amount: '75.00' }]),
    });
    renderTab(invoicesSummary('1325.50'), orgFetch);
    const stat = await screen.findByTestId('org-overview-stat-invoices');
    await waitFor(() => expect(stat.textContent).toContain('$1,250.50 + €75.00'));
    expect(stat.textContent).not.toContain('1,325.50');
    // The record's own fetch, so the amounts are this organization's, whichever one the header shows.
    expect(vi.mocked(orgFetch).mock.calls.some(([path]) => path === '/invoices/totals')).toBe(true);
  });

  it('shows no amount until the amounts are there', async () => {
    renderTab(invoicesSummary('1325.50'), fetchFor({ invoiceTotals: () => new Promise<Response>(() => undefined) }));
    const stat = await screen.findByTestId('org-overview-stat-invoices');
    expect(stat.textContent).not.toMatch(/\d/);
  });

  it.each([
    ['a refused read', () => json({ error: 'boom' }, 500)],
    ['an answer without amounts', () => json({ data: {} })],
    ['an amount that is no number', () => invoiceTotals([{ currencyCode: 'USD', amount: 'not-a-number' }])],
  ])('says that the amount could not be loaded after %s, not the sum and not zero', async (_name, invoiceTotalsAnswer) => {
    renderTab(invoicesSummary('1325.50'), fetchFor({ invoiceTotals: invoiceTotalsAnswer }));
    const stat = await screen.findByTestId('org-overview-stat-invoices');
    await waitFor(() => expect(stat.textContent).toContain("Couldn't load the amount"));
    expect(stat.textContent).not.toMatch(/\d|NaN/);
  });

  it.each([
    ['org-overview-critical-alerts-failed', { alerts: () => json({}, 500) }, {}],
    ['org-overview-activity-failed', { activity: () => json({}, 500) }, {}],
    ['org-overview-critical-alerts-mismatch', {}, { alerts: { open: 2, critical: 2, high: 0 } }],
  ])('Retry in %s reads an amount again that could not be loaded', async (place, handlers, summary) => {
    let broken = true;
    const answer = () => (broken ? json({}, 500) : invoiceTotals([{ currencyCode: 'USD', amount: '75.00' }]));
    renderTab({ ...invoicesSummary('75.00'), ...summary }, fetchFor({ ...handlers, invoiceTotals: answer }));
    const stat = await screen.findByTestId('org-overview-stat-invoices');
    await waitFor(() => expect(stat.textContent).toContain("Couldn't load the amount"));
    broken = false;
    fireEvent.click(within(await screen.findByTestId(place)).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(stat.textContent).toContain('$75.00'));
  });

  it('Try again stands at the amount itself when only that read failed, outside the link, and reads only the amount', async () => {
    let broken = true;
    const answer = () => (broken ? json({}, 500) : invoiceTotals([{ currencyCode: 'USD', amount: '75.00' }]));
    const orgFetch = fetchFor({ invoiceTotals: answer });
    renderTab(invoicesSummary('75.00'), orgFetch);
    const retry = await screen.findByTestId('org-overview-invoices-retry');
    expect(retry).toHaveTextContent('Try again');
    expect(retry.closest('a')).toBeNull();
    const stat = () => screen.getByTestId('org-overview-stat-invoices');
    expect(stat()).toHaveAttribute('href', '#billing');

    vi.mocked(orgFetch).mockClear();
    fireEvent.click(retry);
    await waitFor(() => expect(orgFetch).toHaveBeenCalled());
    // Still failed: the button is there for another press.
    expect(await screen.findByTestId('org-overview-invoices-retry')).toBeInTheDocument();
    expect(stat().textContent).toContain("Couldn't load the amount");

    broken = false;
    fireEvent.click(screen.getByTestId('org-overview-invoices-retry'));
    await waitFor(() => expect(stat().textContent).toContain('$75.00'));
    expect(screen.queryByTestId('org-overview-invoices-retry')).toBeNull();
    expect(vi.mocked(orgFetch).mock.calls.map(([path]) => path)).toEqual(['/invoices/totals', '/invoices/totals']);
  });

  it('Try again leaves the focus on the section, or on the button when it fails again', async () => {
    const user = userEvent.setup();
    let broken = true;
    renderTab(invoicesSummary('75.00'), fetchFor({
      invoiceTotals: () => (broken ? json({}, 500) : invoiceTotals([{ currencyCode: 'USD', amount: '75.00' }])),
    }));
    (await screen.findByTestId('org-overview-invoices-retry')).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('org-overview-invoices-retry')).toHaveFocus());
    broken = false;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('org-overview-invoices-retry')).toBeNull());
    const section = screen.getByTestId('org-overview-account');
    await waitFor(() => expect(within(section).getByRole('heading', { level: 2 })).toHaveFocus());
  });

  it('Retry keeps an amount that is there while it is read again, and asks for none without the section', async () => {
    let reads = 0;
    const second = new Promise<Response>(() => undefined);
    const orgFetch = fetchFor({
      activity: () => json({}, 500),
      invoiceTotals: () => ((reads += 1) === 1 ? invoiceTotals([{ currencyCode: 'USD', amount: '75.00' }]) : second),
    });
    const { unmount } = renderTab(invoicesSummary('75.00'), orgFetch);
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-invoices').textContent).toContain('$75.00'));
    fireEvent.click(within(await screen.findByTestId('org-overview-activity-failed')).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByTestId('org-overview-stat-invoices').textContent).toContain('$75.00');
    unmount();

    renderTab(BASE_SUMMARY, orgFetch);
    fireEvent.click(within(await screen.findByTestId('org-overview-activity-failed')).getByRole('button', { name: 'Try again' }));
    await screen.findByTestId('org-overview-activity-failed');
    expect(reads).toBe(2);
  });

  it('asks for no amounts when there is no invoice section to fill', async () => {
    const orgFetch = fetchFor({});
    renderTab(BASE_SUMMARY, orgFetch);
    await waitFor(() => expect(orgFetch).toHaveBeenCalled());
    renderTab(invoicesSummary('5.00'), orgFetch, false, 'off');
    expect(vi.mocked(orgFetch).mock.calls.filter(([path]) => path.startsWith('/invoices'))).toHaveLength(0);
  });

  it('leads with the overdue count when invoices are overdue, rather than the next due date', async () => {
    renderTab(
      {
        ...BASE_SUMMARY,
        invoices: { outstanding: '900.00', currencyCode: 'USD', nextDueAt: '2026-10-01T00:00:00.000Z', overdueCount: 3 },
      },
      fetchFor({}),
    );
    const overdue = await screen.findByTestId('org-overview-stat-invoices-overdue');
    expect(overdue).toHaveTextContent('3 overdue');
    expect(screen.getByTestId('org-overview-account')).not.toHaveTextContent('Next due');
    // Overdue is the one account sub-line that earns the destructive tone.
    expect(overdue).toHaveClass('text-destructive');
    // Its own link, beside the one of the amount, which is of every open invoice.
    expect(overdue).toHaveAttribute('href', overdueInvoicesHash());
    expect(overdue.parentElement?.closest('a')).toBeNull();
    expect(screen.getByTestId('org-overview-stat-invoices')).toHaveAttribute('href', '#billing');
  });

  it('shows the overdue count as plain text when the billing tab is not there', async () => {
    render(
      <OrgOverviewTab
        orgId={ORG_ID}
        orgFetch={fetchFor({})}
        summary={{ ...BASE_SUMMARY, invoices: { outstanding: '9', currencyCode: 'USD', nextDueAt: null, overdueCount: 3 } }}
        summaryFailed={false}
        tabs={['overview']}
      />,
    );
    const overdue = await screen.findByTestId('org-overview-stat-invoices-overdue');
    expect(overdue).toHaveTextContent('3 overdue');
    expect(overdue.tagName).not.toBe('A');
  });

  it('keeps a not-overdue invoice sub-line muted', async () => {
    renderTab(ACCOUNT_SUMMARY, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-invoices');
    expect(stat.querySelector('.text-destructive')).toBeNull();
  });

  it('formats a non-USD balance in its own currency, and a zero in the currency of the last invoice', async () => {
    const { unmount } = renderTab(invoicesSummary('75.00'), fetchFor({ invoiceTotals: () => invoiceTotals([{ currencyCode: 'EUR', amount: '75.00' }], 'EUR') }));
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-invoices').textContent).toContain('€75.00'));
    expect(screen.getByTestId('org-overview-stat-invoices').textContent).not.toContain('$');
    unmount();
    renderTab(invoicesSummary('0'), fetchFor({ invoiceTotals: () => invoiceTotals([], 'EUR') }));
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-invoices').textContent).toContain('€0.00'));
  });

  it('shows the next contract renewal, or says there is none', async () => {
    const { unmount } = renderTab(ACCOUNT_SUMMARY, fetchFor({}));
    expect((await screen.findByTestId('org-overview-stat-contracts')).textContent).toContain('Next renewal');
    unmount();
    renderTab({ ...ACCOUNT_SUMMARY, contracts: { active: 1, nextRenewalAt: null } }, fetchFor({}));
    expect((await screen.findByTestId('org-overview-stat-contracts')).textContent).toContain('No upcoming renewal');
  });

  it('encodes the org id into the portal-users settings link', async () => {
    render(
      <OrgOverviewTab orgId="a b/c" orgFetch={fetchFor({})} summary={{ ...BASE_SUMMARY, portalUsers: { count: 1 } }} summaryFailed={false} />,
    );
    expect(await screen.findByTestId('org-overview-stat-portalUsers')).toHaveAttribute(
      'href',
      '/settings/organizations/a%20b%2Fc#portal',
    );
  });

  it('still shows the key dates card when the caller can read no account section', async () => {
    renderTab(BASE_SUMMARY, fetchFor({}));
    const tier = await screen.findByTestId('org-overview-account-tier');
    expect(within(tier).queryByTestId('org-overview-account')).toBeNull();
    expect(within(tier).getByTestId('org-key-dates')).toBeTruthy();
  });

  it('places the key dates card inside the account tier, not orphaned after the feeds', async () => {
    renderTab(ACCOUNT_SUMMARY, fetchFor({}));
    const tier = await screen.findByTestId('org-overview-account-tier');
    expect(within(tier).getByTestId('org-overview-account')).toBeTruthy();
    expect(within(tier).getByTestId('org-key-dates')).toBeTruthy();
  });
});

describe('OrgOverviewTab — absent sections and tab visibility', () => {
  it('omits every stat whose summary section is absent, rather than zeroing it', async () => {
    renderTab(
      {
        ...BASE_SUMMARY,
        devices: { total: 10, online: 7, offline: 3 },
        contracts: { active: 2, nextRenewalAt: '2026-12-01T00:00:00.000Z' },
        contacts: { count: 4, primary: null },
      },
      fetchFor({}),
    );
    await screen.findByTestId('org-overview-stat-devices');
    expect(screen.getByTestId('org-overview-stat-contracts')).toBeTruthy();
    expect(screen.getByTestId('org-overview-stat-contacts')).toBeTruthy();
    expect(screen.queryByTestId('org-overview-stat-alerts')).toBeNull();
    expect(screen.queryByTestId('org-overview-stat-tickets')).toBeNull();
    expect(screen.queryByTestId('org-overview-stat-invoices')).toBeNull();
    expect(screen.queryByTestId('org-overview-stat-portalUsers')).toBeNull();
  });

  it('drops the fleet strip entirely when the caller can read none of its sections', async () => {
    renderTab({ ...BASE_SUMMARY, contacts: { count: 4, primary: null } }, fetchFor({}));
    await screen.findByTestId('org-overview-account');
    expect(screen.queryByTestId('org-overview-fleet')).toBeNull();
  });

  it('says the summary is unavailable — and shows no stats — when the summary fetch failed', async () => {
    renderTab(null, fetchFor({}), true);
    await waitFor(() => expect(screen.getByTestId('org-overview-summary-error')).toBeTruthy());
    expect(screen.queryByTestId('org-overview-fleet')).toBeNull();
    expect(screen.queryByTestId('org-overview-account')).toBeNull();
  });

  it('renders a stat without a link when its tab is not visible to this user', async () => {
    render(
      <OrgOverviewTab
        orgId={ORG_ID}
        orgFetch={fetchFor({})}
        summary={{ ...BASE_SUMMARY, devices: { total: 10, online: 7, offline: 3 }, contacts: { count: 4, primary: null } }}
        summaryFailed={false}
        tabs={['overview', 'contacts']}
      />,
    );
    const devices = await screen.findByTestId('org-overview-stat-devices');
    expect(devices.tagName).not.toBe('A');
    expect(devices.closest('a')).toBeNull();
    expect(screen.getByTestId('org-overview-stat-contacts')).toHaveAttribute('href', '#contacts');
  });
});

describe('OrgOverviewTab — Service Management mode gate (#5075 W04)', () => {
  const FULL_SUMMARY: OrgSummary = {
    ...BASE_SUMMARY,
    devices: { total: 10, online: 7, offline: 3 },
    contacts: { count: 4, primary: null },
    tickets: { open: 3, awaitingCustomer: 1 },
    contracts: { active: 2, nextRenewalAt: '2026-12-01T00:00:00.000Z' },
    invoices: { outstanding: '1250.50', currencyCode: 'USD', nextDueAt: '2026-10-01T00:00:00.000Z', overdueCount: 0 },
  };

  it('mode="native" renders every stat the summary carries, including tickets/contracts/invoices', async () => {
    renderTab(FULL_SUMMARY, fetchFor({}), false, 'native');
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-devices')).toBeTruthy());
    expect(screen.getByTestId('org-overview-stat-contacts')).toBeTruthy();
    expect(screen.getByTestId('org-overview-stat-tickets')).toBeTruthy();
    expect(screen.getByTestId('org-overview-stat-contracts')).toBeTruthy();
    expect(screen.getByTestId('org-overview-stat-invoices')).toBeTruthy();
  });

  it('mode="off" keeps devices/contacts but withdraws the tickets/contracts/invoices stats the module owns', async () => {
    renderTab(FULL_SUMMARY, fetchFor({}), false, 'off');
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-devices')).toBeTruthy());
    expect(screen.getByTestId('org-overview-stat-contacts')).toBeTruthy();
    expect(screen.queryByTestId('org-overview-stat-tickets')).toBeNull();
    expect(screen.queryByTestId('org-overview-stat-contracts')).toBeNull();
    expect(screen.queryByTestId('org-overview-stat-invoices')).toBeNull();
  });
});

describe('OrgOverviewTab — feeds header and timestamps (#9020)', () => {
  it('gives Recent activity a "View all" link to the Activity tab', async () => {
    renderTab(BASE_SUMMARY, fetchFor({}));
    const link = await screen.findByTestId('org-overview-activity-view-all');
    expect(link).toHaveAttribute('href', '#activity');
    expect(link.textContent).toBe('View all activity');
  });

  it('omits the "View all" link when the Activity tab is hidden from this user', async () => {
    render(
      <OrgOverviewTab orgId={ORG_ID} orgFetch={fetchFor({})} summary={BASE_SUMMARY} summaryFailed={false} tabs={['overview']} />,
    );
    await screen.findByTestId('org-overview-activity');
    expect(screen.queryByTestId('org-overview-activity-view-all')).toBeNull();
  });

  it('drops seconds from feed timestamps', async () => {
    renderTab(
      BASE_SUMMARY,
      fetchFor({
        activity: () => json({ logs: [{ id: 'a1', action: 'device.created', timestamp: '2026-09-05T10:00:37.000Z' }] }),
        alerts: () =>
          json({ data: [{ id: 'al-1', title: 'Disk full', severity: 'critical', status: 'active', createdAt: '2026-09-05T10:00:37.000Z' }] }),
      }),
    );
    await waitFor(() => expect(screen.getByText('Disk full')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('org-overview-activity').textContent).toContain('Device'));
    const hms = /\d{1,2}:\d{2}:\d{2}/;
    const hm = /\d{1,2}:\d{2}/;
    // Positive half: a time IS rendered, just without seconds.
    expect(screen.getByTestId('org-overview-activity').textContent).toMatch(hm);
    expect(screen.getByTestId('org-overview-critical-alerts').textContent).toMatch(hm);
    expect(screen.getByTestId('org-overview-activity').textContent).not.toMatch(hms);
    expect(screen.getByTestId('org-overview-critical-alerts').textContent).not.toMatch(hms);
  });
});

describe('OrgOverviewTab — critical alert device link (ui-flow W03)', () => {
  const criticalAlert = {
    id: 'al-1',
    title: 'Disk full',
    severity: 'critical',
    status: 'active',
    deviceId: 'dev-1',
    deviceHostname: 'edge-01',
    createdAt: '2026-09-05T10:00:00.000Z',
  };

  it('renders a backup workload subject without a device link', async () => {
    const workload = { ...criticalAlert, title: 'Backup failed', deviceId: null, deviceHostname: null,
      ownerKind: 'backup_workload', ownerLabel: 'Microsoft 365 mail backup',
      subjectName: 'Microsoft 365 mail backup · Example organization' };
    const { container } = renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ data: [workload] }) }));
    const chip = await screen.findByTestId('alert-subject-chip');
    expect(chip).toHaveAttribute('href', '/backup#overview&health.source=provider');
    expect(chip).toHaveTextContent(workload.subjectName);
    expect(screen.queryByTestId('device-record-link')).toBeNull();
    expect(container.querySelector('a[href*="/devices/null"]')).toBeNull();
  });

  it('links topology owners to their site even when their provenance device is present', async () => {
    const topology = { ...criticalAlert, ownerKind: 'topology_site', topologySiteId: 'site-1',
      ownerLabel: 'Primary site', subjectName: 'Primary site' };
    renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ data: [topology] }) }));
    expect(await screen.findByTestId('alert-subject-chip')).toHaveAttribute('href', '/discovery#topology/site/site-1');
    expect(screen.queryByTestId('device-record-link')).toBeNull();
  });

  it('links a critical alert hostname to the device', async () => {
    renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ data: [criticalAlert] }) }));
    const link = await screen.findByTestId('device-record-link');
    expect(link).toHaveAttribute('href', '/devices/dev-1');
    expect(link).toHaveTextContent('edge-01');
  });

  it('prints the hostname as text when the alert has no deviceId', async () => {
    const { deviceId: _omit, ...detached } = criticalAlert;
    renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ data: [detached] }) }));
    await waitFor(() => expect(screen.getByText(/edge-01/)).toBeTruthy());
    expect(screen.queryByTestId('device-record-link')).toBeNull();
  });
});

describe('OrgOverviewTab — feeds distinguish "nothing" from "could not find out"', () => {
  it('shows the empty state only when the request genuinely returned no rows', async () => {
    renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ data: [] }), activity: () => json({ logs: [] }) }));
    await waitFor(() => expect(screen.getByText('No open critical alerts.')).toBeTruthy());
    expect(screen.getByText('No recorded activity yet.')).toBeTruthy();
    expect(screen.queryByTestId('org-overview-critical-alerts-failed')).toBeNull();
    expect(screen.queryByTestId('org-overview-activity-failed')).toBeNull();
  });

  it('does NOT claim "no critical alerts" when the alerts request 403s', async () => {
    // The regression that matters: a tech without alerts:read must not be told
    // this customer has nothing critical open. That is a false negative in a
    // monitoring tool, and it is actionable — they would not escalate.
    renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ error: 'forbidden' }, 403) }));
    await waitFor(() => expect(screen.getByTestId('org-overview-critical-alerts-failed')).toBeTruthy());
    expect(screen.queryByText('No open critical alerts.')).toBeNull();
  });

  it('does NOT claim "no recorded activity" when the activity request fails', async () => {
    renderTab(BASE_SUMMARY, fetchFor({ activity: () => json({ error: 'boom' }, 500) }));
    await waitFor(() => expect(screen.getByTestId('org-overview-activity-failed')).toBeTruthy());
    expect(screen.queryByText('No recorded activity yet.')).toBeNull();
  });

  it('reports a thrown request (network / org-pin conflict) as a failure, not as empty', async () => {
    const orgFetch = vi.fn(async (path: string) => {
      if (path.includes('/alerts')) throw new Error('network down');
      return json({ logs: [] });
    }) as unknown as OrgFetch;
    renderTab(BASE_SUMMARY, orgFetch);
    await waitFor(() => expect(screen.getByTestId('org-overview-critical-alerts-failed')).toBeTruthy());
  });

  it('keeps one feed intact when the other fails', async () => {
    renderTab(
      BASE_SUMMARY,
      fetchFor({
        alerts: () => json({ error: 'forbidden' }, 403),
        activity: () => json({ logs: [{ id: 'a1', action: 'device.created', timestamp: '2026-09-05T10:00:00.000Z' }] }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId('org-overview-critical-alerts-failed')).toBeTruthy());
    // The surviving feed still rendered its row, and the tiles are untouched.
    expect(screen.getByTestId('org-overview-activity').textContent).toContain('Device');
    expect(screen.queryByTestId('org-overview-activity-failed')).toBeNull();
  });

  it('retries just that feed from its failure state', async () => {
    const user = userEvent.setup();
    let alertsAttempt = 0;
    const orgFetch = vi.fn(async (path: string) => {
      if (path.includes('/alerts')) {
        alertsAttempt += 1;
        return alertsAttempt === 1
          ? json({ error: 'boom' }, 500)
          : json({ data: [{ id: 'al-1', title: 'Disk full', severity: 'critical', status: 'active', createdAt: '2026-09-05T10:00:00.000Z' }] });
      }
      return json({ logs: [] });
    }) as unknown as OrgFetch;

    renderTab(BASE_SUMMARY, orgFetch);
    await waitFor(() => expect(screen.getByTestId('org-overview-critical-alerts-failed')).toBeTruthy());
    await user.click(screen.getByTestId('org-overview-critical-alerts-failed').querySelector('button')!);
    await waitFor(() => expect(screen.getByText('Disk full')).toBeTruthy());
    expect(screen.queryByTestId('org-overview-critical-alerts-failed')).toBeNull();
  });

  it('leaves a forensic trail — a failed feed is logged, not swallowed', async () => {
    renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ error: 'forbidden' }, 403) }));
    await waitFor(() => expect(screen.getByTestId('org-overview-critical-alerts-failed')).toBeTruthy());
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('critical alerts'));
  });
});

describe('OrgOverviewTab — jump-offs (#14525)', () => {
  const UUID = '11111111-2222-4333-8444-555555555555';
  const render14525 = (orgFetch: OrgFetch = fetchFor({})) =>
    render(<OrgOverviewTab orgId={UUID} orgFetch={orgFetch} summary={BASE_SUMMARY} summaryFailed={false} />);

  beforeEach(() => {
    granted.clear();
    FEED_GRANTS.forEach((grant) => granted.add(grant));
    granted.add('devices:read');
    granted.add('topology:read');
    granted.add('backup:read');
    applyOrgSwitch.mockClear();
    vi.mocked(navigateTo).mockClear();
    useOrgStore.setState({ currentOrgId: 'another-org' } as never);
  });

  it('renders entries for policies, software, assets and map', async () => {
    render14525();
    for (const id of ['policies', 'software', 'networkAssets', 'networkMap']) {
      expect(await screen.findByTestId(`record-jump-off-${id}`)).toBeTruthy();
    }
  });

  it('policies links to the organization-scoped list and does not switch', async () => {
    render14525();
    const link = await screen.findByTestId('record-jump-off-policies');
    expect(link.getAttribute('href')).toContain('/configuration-policies#');
    expect(link.getAttribute('href')).toContain(`org=${UUID}`);
    await userEvent.click(link);
    expect(applyOrgSwitch).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it.each([
    ['ctrl click', { ctrlKey: true }],
    ['meta click', { metaKey: true }],
    ['shift click', { shiftKey: true }],
    ['middle click', { button: 1 }],
  ])('a %s keeps the anchor default and does not switch', async (_name, init) => {
    render14525();
    const link = await screen.findByTestId('record-jump-off-software');
    const notPrevented = fireEvent.click(link, init);
    expect(notPrevented).toBe(true);
    expect(applyOrgSwitch).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it.each([
    ['software', '/software-inventory'],
    ['networkAssets', '/discovery#assets'],
    ['networkMap', '/discovery#topology/view/overview'],
    ['printers', '/monitoring/printers'],
    ['customFields', '/settings/custom-fields'],
    ['backups', '/backup'],
  ])('%s switches to this organization first when the header differs', async (id, destination) => {
    render14525();
    await userEvent.click(await screen.findByTestId(`record-jump-off-${id}`));
    expect(applyOrgSwitch).toHaveBeenCalledTimes(1);
    expect(applyOrgSwitch).toHaveBeenCalledWith(UUID, expect.any(String), destination);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('goes straight there when the header already shows this organization', async () => {
    useOrgStore.setState({ currentOrgId: UUID } as never);
    render14525();
    await userEvent.click(await screen.findByTestId('record-jump-off-software'));
    expect(applyOrgSwitch).not.toHaveBeenCalled();
    expect(navigateTo).toHaveBeenCalledWith('/software-inventory');
  });

  it('omits every entry without devices:read, and the map without topology:read', async () => {
    granted.delete('topology:read');
    const { unmount } = render14525();
    await screen.findByTestId('record-jump-off-software');
    expect(screen.queryByTestId('record-jump-off-networkMap')).toBeNull();
    unmount();
    granted.clear();
    render14525();
    await screen.findByTestId('org-overview-tab');
    expect(screen.queryByTestId('record-jump-off-policies')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-software')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-networkAssets')).toBeNull();
  });

  it('offers backups by their own permission, printers and custom fields by devices:read', async () => {
    granted.clear();
    granted.add('backup:read');
    const { unmount } = render14525();
    expect(await screen.findByTestId('record-jump-off-backups')).toHaveTextContent('Device Backup');
    expect(screen.queryByTestId('record-jump-off-printers')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-customFields')).toBeNull();
    unmount();
    granted.clear();
    granted.add('devices:read');
    render14525();
    expect(await screen.findByTestId('record-jump-off-printers')).toHaveTextContent('Printers');
    expect(screen.getByTestId('record-jump-off-customFields')).toHaveTextContent('Custom Fields');
    expect(screen.queryByTestId('record-jump-off-backups')).toBeNull();
  });

  it('draws no entry for a non-uuid organization id', async () => {
    renderTab(BASE_SUMMARY, fetchFor({}));
    await screen.findByTestId('org-overview-tab');
    expect(screen.queryByTestId('record-jump-off-policies')).toBeNull();
  });

  it('keeps the alerts link on ?orgId=', async () => {
    render14525();
    const link = within(await screen.findByTestId('org-overview-critical-alerts')).getByRole('link', { name: /view all/i });
    expect(link.getAttribute('href')?.split('#')[0]).toBe(`/alerts?orgId=${UUID}`);
  });
});

describe('OrgOverviewTab — device states', () => {
  it('names the devices that are neither online nor offline, and the numbers add up to the total', async () => {
    renderTab(
      { ...BASE_SUMMARY, devices: { total: 12, online: 4, offline: 2, maintenance: 3, quarantined: 1, updating: 1, pending: 1 } },
      fetchFor({}),
    );
    const stat = await screen.findByTestId('org-overview-stat-devices');
    const words = { online: '4 Online', offline: '2 Offline', maintenance: '3 Maintenance', quarantined: '1 Quarantined', updating: '1 Updating', pending: '1 Pending', total: '12 Total' };
    for (const [key, text] of Object.entries(words)) {
      expect(within(stat).getByTestId(`org-overview-stat-devices-${key}`).textContent).toBe(text);
    }
  });

  it('does not say "All online" when no device is offline but one is in maintenance', async () => {
    renderTab({ ...BASE_SUMMARY, devices: { total: 3, online: 2, offline: 0, maintenance: 1, quarantined: 0, updating: 0, pending: 0 } }, fetchFor({}));
    const stat = await screen.findByTestId('org-overview-stat-devices');
    expect(stat.textContent).not.toContain('All online');
    expect(within(stat).getByTestId('org-overview-stat-devices-maintenance')).toBeTruthy();
    expect(within(stat).queryByTestId('org-overview-stat-devices-offline')).toBeNull();
    expect(within(stat).queryByTestId('org-overview-stat-devices-pending')).toBeNull();
  });
});

describe('OrgOverviewTab — recent activity names what it links', () => {
  const USER_ID = '11111111-2222-4333-8444-555555555555';
  const DEVICE_ID = '66666666-2222-4333-8444-555555555555';
  const entry = (over: Record<string, unknown> = {}) => ({
    id: 'a1',
    action: 'device.update',
    timestamp: '2026-09-05T10:00:00.000Z',
    user: { id: USER_ID, name: 'Dana Reed', email: 'dana@acme.test', role: 'user' },
    resource: { type: 'device', id: DEVICE_ID, name: 'FRONT-DESK' },
    details: {},
    ...over,
  });
  const feed = async (...logs: unknown[]) => {
    renderTab(BASE_SUMMARY, fetchFor({ activity: () => json({ data: logs }) }));
    const section = await screen.findByTestId('org-overview-activity');
    await within(section).findAllByRole('listitem');
    return within(section);
  };
  afterEach(() => {
    granted.delete('users:read');
    granted.add('devices:read');
  });

  it('links the person and the resource', async () => {
    granted.add('users:read');
    const section = await feed(entry());
    expect(section.getByRole('link', { name: 'Dana Reed' })).toHaveAttribute('href', `/settings/users#${USER_ID}`);
    expect(section.getByRole('link', { name: 'FRONT-DESK' })).toHaveAttribute('href', `/devices/${DEVICE_ID}`);
  });

  it('names them without a link when the person may not open them', async () => {
    granted.delete('devices:read');
    const section = await feed(entry());
    expect(section.getByText('Dana Reed')).toBeTruthy();
    expect(section.getByText('FRONT-DESK')).toBeTruthy();
    expect(section.queryByRole('link', { name: /Dana Reed|FRONT-DESK/ })).toBeNull();
  });

  it.each([
    ['portal.ticket.create', {}],
    ['contract.document.download', { principal: 'portal_user' }],
    ['client_ai.session.create', { principalType: 'portal_user' }],
  ])(
    'gives the customer of %s (%o) no link: they have no row in Settings, Users',
    async (action, details) => {
      granted.add('users:read');
      const section = await feed(entry({ action, details }));
      expect(section.getByText('Dana Reed')).toBeTruthy();
      expect(section.queryByTestId('user-record-link')).toBeNull();
    },
  );

  it.each([
    ['contract.document.download', { format: 'pdf' }],
    ['office_addin.ticket.created_from_email', { principalType: 'user' }],
  ])('links the staff member of %s (%o)', async (action, details) => {
    granted.add('users:read');
    const section = await feed(entry({ action, details }));
    expect(section.getByRole('link', { name: 'Dana Reed' })).toHaveAttribute('href', `/settings/users#${USER_ID}`);
  });

  it('names an organization that the entry says was merged into this one, without a link to a page that is gone', async () => {
    granted.add('organizations:read');
    try {
      const section = await feed(entry({
        action: 'org.merge.requested',
        resource: { type: 'organization', id: DEVICE_ID, name: 'Merged Away Ltd' },
        details: { survivorId: ORG_ID, survivorName: 'Acme Dental' },
      }));
      expect(section.getByText('Merged Away Ltd')).toBeTruthy();
      expect(section.queryByRole('link', { name: 'Merged Away Ltd' })).toBeNull();
    } finally {
      granted.delete('organizations:read');
    }
  });

  it('gives an agent no link to a user, and draws nothing for a resource without a name', async () => {
    granted.add('users:read');
    const section = await feed(entry({
      user: { id: USER_ID, name: 'Agent (FRONT-DESK)', email: '', role: 'agent' },
      resource: { type: 'device', id: DEVICE_ID, name: '' },
    }));
    expect(section.getByText('Agent (FRONT-DESK)')).toBeTruthy();
    expect(section.queryByTestId('user-record-link')).toBeNull();
    expect(section.queryByTestId('device-record-link')).toBeNull();
  });
});

describe('OrgOverviewTab — what the person may not read is neither asked for nor shown', () => {
  const PARTS = [
    ['audit:read', 'org-overview-activity', '/audit-logs'],
    ['alerts:read', 'org-overview-critical-alerts', '/alerts'],
    ['contracts:read', 'org-key-dates', '/key-dates'],
  ] as const;
  const asked = (orgFetch: OrgFetch, path: string) => vi.mocked(orgFetch).mock.calls.some(([url]) => url.includes(path));
  const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });

  it.each(PARTS)('without %s only that part is missing', async (grant, testId, path) => {
    granted.delete(grant);
    const orgFetch = fetchFor({});
    renderTab(BASE_SUMMARY, orgFetch);
    await settle();
    expect(screen.queryByTestId(testId)).toBeNull();
    expect(asked(orgFetch, path)).toBe(false);
    for (const [other, otherId, otherPath] of PARTS) {
      if (other === grant) continue;
      expect(screen.getByTestId(otherId)).toBeInTheDocument();
      expect(asked(orgFetch, otherPath)).toBe(true);
    }
  });

  it('with none of the three nothing of them is left, also no error', async () => {
    FEED_GRANTS.forEach((grant) => granted.delete(grant));
    const orgFetch = fetchFor({});
    renderTab(BASE_SUMMARY, orgFetch);
    await settle();
    for (const [, testId, path] of PARTS) {
      expect(screen.queryByTestId(testId)).toBeNull();
      expect(asked(orgFetch, path)).toBe(false);
    }
    expect(screen.queryByTestId('org-overview-activity-failed')).toBeNull();
  });
});

describe('OrgOverviewTab — the critical alerts are the ones the tile counts', () => {
  const row = (id: string, status: string) => ({
    id, title: `Alert ${id}`, severity: 'critical', status, deviceId: null, deviceHostname: null, createdAt: '2026-09-05T10:00:00.000Z',
  });
  const HASH = encodeAlertsHash({ status: ['active', 'acknowledged'], severity: ['critical'] });

  it('asks for active and acknowledged alerts and shows the status of each row', async () => {
    const orgFetch = fetchFor({ alerts: () => json({ data: [row('a1', 'active'), row('a2', 'acknowledged')], pagination: { total: 2 } }) });
    renderTab({ ...BASE_SUMMARY, alerts: { open: 2, critical: 2, high: 0 } }, orgFetch);
    expect((await screen.findByTestId('org-overview-critical-alert-a1')).textContent).toContain('Active');
    expect(screen.getByTestId('org-overview-critical-alert-a2').textContent).toContain('Acknowledged');
    const path = vi.mocked(orgFetch).mock.calls.map(([p]) => p).find((p) => p.startsWith('/alerts'))!;
    expect(new URLSearchParams(path.split('?')[1]).get('status')).toBe('active,acknowledged');
    expect(screen.queryByTestId('org-overview-critical-alerts-more')).toBeNull();
  });

  it('says how many there are when there are more than it shows', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(`a${i}`, 'active'));
    renderTab(BASE_SUMMARY, fetchFor({ alerts: () => json({ data: rows, pagination: { total: 23 } }) }));
    expect((await screen.findByTestId('org-overview-critical-alerts-more')).textContent).toBe('Showing 10 of 23 alerts.');
  });

  it('does not say that there is none while the tile counts one, and reads again on Retry', async () => {
    let answer: unknown[] = [];
    renderTab(
      { ...BASE_SUMMARY, alerts: { open: 1, critical: 1, high: 0 } },
      fetchFor({ alerts: () => json({ data: answer, pagination: { total: answer.length } }) }),
    );
    const notice = await screen.findByTestId('org-overview-critical-alerts-mismatch');
    expect(screen.queryByText('No open critical alerts.')).toBeNull();
    answer = [row('late', 'acknowledged')];
    fireEvent.click(within(notice).getByRole('button'));
    expect(await screen.findByTestId('org-overview-critical-alert-late')).toBeTruthy();
  });

  it('opens these alerts: the click switches to this organization first and keeps the filter', async () => {
    applyOrgSwitch.mockClear();
    useOrgStore.setState({ currentOrgId: 'another-org' });
    renderTab(BASE_SUMMARY, fetchFor({}));
    const link = within(await screen.findByTestId('org-overview-critical-alerts')).getByRole('link', { name: 'View all critical alerts' });
    expect(link.getAttribute('href')).toBe(`/alerts?orgId=${ORG_ID}${HASH}`);
    expect(parseAlertsHash(new URL(link.getAttribute('href')!, 'http://x').hash)).toMatchObject({
      unreadable: false,
      filter: { conditions: [
        { field: 'status', operator: 'in', value: ['active', 'acknowledged'] },
        { field: 'severity', operator: 'equals', value: 'critical' },
      ] },
    });
    fireEvent.click(link);
    expect(applyOrgSwitch).toHaveBeenCalledWith(ORG_ID, expect.any(String), `/alerts${HASH}`);
  });

  it('goes straight there when the header already shows this organization', async () => {
    applyOrgSwitch.mockClear();
    useOrgStore.setState({ currentOrgId: ORG_ID });
    renderTab(BASE_SUMMARY, fetchFor({}));
    fireEvent.click(within(await screen.findByTestId('org-overview-critical-alerts')).getByRole('link', { name: 'View all critical alerts' }));
    expect(navigateTo).toHaveBeenLastCalledWith(`/alerts${HASH}`);
    expect(applyOrgSwitch).not.toHaveBeenCalled();
  });
});

describe('OrgOverviewTab on a small screen', () => {
  it('has no grid that grows with a long name', async () => {
    renderTab({ ...BASE_SUMMARY, contacts: { count: 4, primary: null } }, fetchFor({}));
    await screen.findByTestId('org-overview-account-tier');
    // Without a column of its own below the breakpoint a grid is as wide as its longest line (#14905).
    const open = [...document.querySelectorAll('[class*="grid-cols-"]')].filter(
      (grid) => !/(^| )grid-cols-/.test(grid.className),
    );
    expect(open.map((grid) => grid.className)).toEqual([]);
  });
});

describe('OrgOverviewTab — the summary could not be read', () => {
  it('Try again repairs it, takes no second press and keeps the focus on the tab', async () => {
    let answer!: () => void;
    const again = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    const tab = (summary: OrgSummary | null) => (
      <OrgOverviewTab orgId={ORG_ID} orgFetch={fetchFor({})} summary={summary} summaryFailed={summary === null} onReadSummaryAgain={again} />
    );
    const view = render(tab(null));
    const notice = screen.getByTestId('org-overview-summary-error');
    expect(notice).toHaveTextContent('Summary counts are unavailable right now.');
    const retry = within(notice).getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(again).toHaveBeenCalledTimes(1);
    retry.focus();
    answer();
    view.rerender(tab(BASE_SUMMARY));
    expect(screen.queryByTestId('org-overview-summary-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('org-overview-tab')).toContainElement(document.activeElement as HTMLElement));
  });
});
