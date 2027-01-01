import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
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
  data: titles.map((title) => ({ kind: 'tracked', source: 'breeze', sourceId: title, title, severity: 'p1', edrStatus: null, status: 'analyzing', deviceId: null, detectedAt: '2026-06-01T00:00:00Z', trackedIncidentId: title, linkOut: null })),
  pagination: { page: 1, limit: 25, total: titles.length ? 40 : 0 },
});

describeFailedReads(fetchWithAuth, [
  { name: 'Incidents', el: () => <IncidentsPage />, url: FEED, id: 'incidents', full: feed('Beacon'), shown: 'Beacon', empty: /No incidents found/ },
]);

describe('Incidents: pages', () => {
  const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));

  it('keeps the heading and the rows while another page is read', async () => {
    const second = deferred<Response>();
    serve(fetchWithAuth, { [`${FEED}?page=2`]: () => second.promise, [FEED]: feed('Beacon') });
    render(<IncidentsPage />);
    await screen.findByText('Beacon');
    next();
    await settle();
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(screen.getByText('Beacon').closest('[aria-busy="true"]')).not.toBeNull();
    second.resolve(await feed('Miner')(''));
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

  it('never lets the answer of an earlier page replace the present one', async () => {
    const slow = deferred<Response>();
    serve(fetchWithAuth, { [`${FEED}?page=2`]: () => slow.promise, [FEED]: feed('Beacon') });
    render(<IncidentsPage />);
    await screen.findByText('Beacon');
    next();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await settle();
    slow.resolve(await feed('Late')(''));
    await settle();
    expect(screen.queryByText('Late')).toBeNull();
    expect(screen.getByText('Beacon')).toBeInTheDocument();
  });
});

describe('Incidents: the page lives in the hash', () => {
  const pages: Record<string, Handler> = { [`${FEED}?page=2`]: feed('Second'), [FEED]: feed('Beacon') };

  it('a reload shows the same page', async () => {
    window.history.replaceState(null, '', '/incidents#page=2');
    serve(fetchWithAuth, pages);
    render(<IncidentsPage />);
    expect(await screen.findByText('Second')).toBeInTheDocument();
  });

  it('a page is written, and Back shows the one before, on an entry the router knows', async () => {
    window.history.replaceState({ index: 3, scrollX: 0, scrollY: 0 }, '', '/incidents');
    serve(fetchWithAuth, pages);
    render(<IncidentsPage />);
    await screen.findByText('Beacon');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Second');
    expect(window.location.hash).toBe('#page=2');
    await settle();
    expect(window.history.state).toMatchObject({ index: expect.any(Number) });

    act(() => window.history.back());
    expect(await screen.findByText('Beacon')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
  });

  it('ignores a kind and a page that do not exist', async () => {
    window.history.replaceState(null, '', '/incidents#kind=other&page=-1');
    serve(fetchWithAuth, pages);
    render(<IncidentsPage />);
    expect(await screen.findByText('Beacon')).toBeInTheDocument();
  });
});
