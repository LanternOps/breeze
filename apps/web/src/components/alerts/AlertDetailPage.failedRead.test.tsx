// What the alert's page says when the alert or its external tickets cannot be read.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

import AlertDetailPage from './AlertDetailPage';

const ALERT = {
  id: 'a-1', title: 'CPU high', message: 'CPU over 90%', severity: 'critical', status: 'acknowledged',
  deviceId: 'd-1', deviceName: 'web-01', orgId: 'org-1', triggeredAt: '2026-08-24T16:00:00Z',
};
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
type Answer = () => unknown;

let alertRead: Answer;
let externalRead: Answer;
let linkedRead: Answer;
const reads = (url: string) => fetchWithAuth.mock.calls.filter(([called]) => called === url).length;

beforeEach(() => {
  alertRead = () => json(ALERT);
  externalRead = () => json({ data: [] });
  linkedRead = () => json({ data: [] });
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/alerts/a-1') return alertRead();
    if (url.endsWith('/external-tickets')) return externalRead();
    if (url === '/alerts/a-1/tickets') return linkedRead();
    if (url === '/alerts/a-1/correlations') return json({ relatedAlerts: [] });
    return json({ data: [] });
  });
});

const FAULTS: Array<[string, Answer]> = [
  ['a 500', () => json({}, 500)],
  ['a network error', () => { throw new TypeError('Failed to fetch'); }],
];

describe('the alert itself', () => {
  it.each(FAULTS)('%s offers Retry, which reads the alert again and keeps focus', async (_name, fault) => {
    alertRead = fault;
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByText("Couldn't load this alert")).toBeInTheDocument();
    const ticketReads = reads('/alerts/a-1/tickets');
    alertRead = () => json(ALERT);
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByRole('heading', { name: 'CPU high' })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load this alert")).toBeNull();
    expect(reads('/alerts/a-1')).toBe(2);
    expect(reads('/alerts/a-1/tickets')).toBe(ticketReads);
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    alertRead = () => json({ error: 'Forbidden' }, 403);
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load this alert")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to alerts' })).toHaveAttribute('href', '/alerts');
  });

  it('an alert that is not there has a state of its own', async () => {
    alertRead = () => json({ error: 'Alert not found' }, 404);
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByText('This alert was not found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to alerts' })).toHaveAttribute('href', '/alerts');
  });

  it.each([
    [403, 'Access denied'],
    [404, 'This alert was not found'],
  ])('a refresh after an action that answers %i takes the record off the screen', async (status, text) => {
    alertRead = () => json({ ...ALERT, status: 'active' });
    render(<AlertDetailPage alertId="a-1" />);
    const acknowledge = await screen.findByRole('button', { name: 'Acknowledge' });
    alertRead = () => json({ error: 'x' }, status);
    fireEvent.click(acknowledge);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'CPU high' })).toBeNull();
  });

  it('a late answer for the alert before never replaces the failure of this one', async () => {
    let late!: (answer: unknown) => void;
    alertRead = () => new Promise((resolve) => { late = resolve; });
    const view = render(<AlertDetailPage alertId="a-1" />);
    await waitFor(() => expect(late).toBeDefined());
    fetchWithAuth.mockImplementation(async (url: string) => (url === '/alerts/a-2' ? json({}, 403) : json({ data: [] })));
    view.rerender(<AlertDetailPage alertId="a-2" />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    late(json(ALERT));
    await Promise.resolve();
    expect(screen.queryByRole('heading', { name: 'CPU high' })).toBeNull();
    expect(screen.getByText('Access denied')).toBeInTheDocument();
  });
});

describe('external tickets', () => {
  it.each(FAULTS)('%s offers Retry, which reads only them', async (_name, fault) => {
    externalRead = fault;
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByText(/External tickets could not be loaded\./)).toBeInTheDocument();
    const alertReads = reads('/alerts/a-1');
    let answer!: (value: unknown) => void;
    externalRead = () => new Promise((resolve) => { answer = resolve; });
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(reads('/alerts/a-1/external-tickets')).toBe(2);
    answer(json({ data: [{ source: 'psa', partnerServicePrincipalId: null, externalId: 'x-1', externalUrl: null, externalNumber: 'INC-7' }] }));
    expect(await screen.findByText('INC-7')).toBeInTheDocument();
    expect(screen.queryByText(/External tickets could not be loaded\./)).toBeNull();
    expect(reads('/alerts/a-1')).toBe(alertReads);
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    externalRead = () => json({ error: 'Forbidden' }, 403);
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByText("You don't have permission to view this.")).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'CPU high' })).toBeInTheDocument();
    expect(screen.queryByText(/External tickets could not be loaded\./)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('the linked tickets', () => {
  it.each(FAULTS)('%s offers Retry, which reads only them', async (_name, fault) => {
    linkedRead = fault;
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByTestId('alert-linked-tickets')).toBeInTheDocument();
    const alertReads = reads('/alerts/a-1');
    linkedRead = () => json({ data: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('alert-linked-tickets')).toBeNull());
    expect(reads('/alerts/a-1/tickets')).toBe(2);
    expect(reads('/alerts/a-1')).toBe(alertReads);
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    linkedRead = () => json({ error: 'Forbidden' }, 403);
    render(<AlertDetailPage alertId="a-1" />);
    expect(await screen.findByTestId('alert-linked-tickets')).toHaveTextContent("You don't have permission to view this");
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
