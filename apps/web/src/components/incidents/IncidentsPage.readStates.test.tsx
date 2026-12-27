import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import IncidentsPage from './IncidentsPage';
import { describeFailedReads } from '../security/readStatesSuite';
import { answer, deferred, FAULTS, serve, settle, type Handler } from '../security/readStatesTestKit';

beforeEach(() => {
  window.history.replaceState(null, '', '/incidents');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const FEED = '/incidents/feed';
const feed = (...titles: string[]): Handler => () => answer({
  data: titles.map((title) => ({ kind: 'finding', source: 'huntress', sourceId: title, title, severity: 'p1', edrStatus: 'open', status: null, deviceId: null, detectedAt: '2026-06-01T00:00:00Z', trackedIncidentId: null, linkOut: null })),
  pagination: { page: 1, limit: 25, total: titles.length ? 40 : 0 },
});
const kind = () => screen.getByLabelText('Kind');

describeFailedReads(fetchWithAuth, [
  { name: 'Incidents', el: () => <IncidentsPage />, url: FEED, id: 'incidents', full: feed('Beacon'), shown: 'Beacon', empty: /No incidents found/ },
]);

describe('Incidents: filter and pages', () => {
  it('keeps the heading, the filter and the rows while another filter is read, and focus on it', async () => {
    const next = deferred<Response>();
    serve(fetchWithAuth, { [`${FEED}?page=1&limit=25&kind`]: () => next.promise, [FEED]: feed('Beacon') });
    render(<IncidentsPage />);
    await screen.findByText('Beacon');
    const filter = kind();
    filter.focus();
    fireEvent.change(filter, { target: { value: 'finding' } });
    await settle();
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(kind()).toBe(filter);
    expect(filter).toHaveFocus();
    expect(screen.getByText('Beacon').closest('[aria-busy="true"]')).not.toBeNull();
    next.resolve(await feed('Miner')(''));
    expect(await screen.findByText('Miner')).toBeInTheDocument();
    expect(screen.queryByText('Beacon')).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it.each(FAULTS)('leaves no rows of the page before when the next one fails with %s', async (_n, fault) => {
    const routes: Record<string, Handler> = { [`${FEED}?page=2`]: fault, [FEED]: feed('Beacon') };
    serve(fetchWithAuth, routes);
    render(<IncidentsPage />);
    await screen.findByText('Beacon');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const retry = await screen.findByTestId('incidents-error-retry');
    expect(screen.queryByText('Beacon')).toBeNull();
    routes[`${FEED}?page=2`] = feed('Miner');
    fireEvent.click(retry);
    expect(await screen.findByText('Miner')).toBeInTheDocument();
  });

  it('never lets the answer of an earlier filter replace the present one', async () => {
    const slow = deferred<Response>();
    serve(fetchWithAuth, { [`${FEED}?page=1&limit=25&kind=finding`]: () => slow.promise, [`${FEED}?page=1&limit=25&kind=tracked`]: feed('Miner'), [FEED]: feed('Beacon') });
    render(<IncidentsPage />);
    await screen.findByText('Beacon');
    fireEvent.change(kind(), { target: { value: 'finding' } });
    await settle();
    fireEvent.change(kind(), { target: { value: 'tracked' } });
    await screen.findByText('Miner');
    slow.resolve(await feed('Late')(''));
    await settle();
    expect(screen.queryByText('Late')).toBeNull();
    expect(screen.getByText('Miner')).toBeInTheDocument();
  });

  it('tells no incidents and none that match apart', async () => {
    serve(fetchWithAuth, { [FEED]: feed() });
    render(<IncidentsPage />);
    expect(await screen.findByTestId('incidents-none')).toBeInTheDocument();
    fireEvent.change(kind(), { target: { value: 'finding' } });
    fireEvent.click(await screen.findByTestId('incidents-no-match-clear-filters'));
    await waitFor(() => expect(kind()).toHaveValue(''));
    expect(await screen.findByTestId('incidents-none')).toBeInTheDocument();
  });
});

describe('Incidents: filter and page live in the hash', () => {
  const pages: Record<string, Handler> = {
    [`${FEED}?page=2&limit=25&kind=finding`]: feed('Second'),
    [`${FEED}?page=1&limit=25&kind=finding`]: feed('First'),
    [FEED]: feed('Beacon'),
  };

  it('a reload shows the same filter and page', async () => {
    window.history.replaceState(null, '', '/incidents#kind=finding&page=2');
    serve(fetchWithAuth, pages);
    render(<IncidentsPage />);
    expect(await screen.findByText('Second')).toBeInTheDocument();
    expect(kind()).toHaveValue('finding');
  });

  it('a filter and a page are written, and Back shows the view before', async () => {
    serve(fetchWithAuth, pages);
    render(<IncidentsPage />);
    await screen.findByText('Beacon');
    fireEvent.change(kind(), { target: { value: 'finding' } });
    await screen.findByText('First');
    expect(window.location.hash).toBe('#kind=finding');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Second');
    expect(window.location.hash).toBe('#kind=finding&page=2');

    window.history.back();
    expect(await screen.findByText('First')).toBeInTheDocument();
    window.history.back();
    expect(await screen.findByText('Beacon')).toBeInTheDocument();
    expect(kind()).toHaveValue('');
  });

  it('ignores a kind and a page that do not exist', async () => {
    window.history.replaceState(null, '', '/incidents#kind=other&page=-1');
    serve(fetchWithAuth, pages);
    render(<IncidentsPage />);
    expect(await screen.findByText('Beacon')).toBeInTheDocument();
    expect(kind()).toHaveValue('');
  });
});
