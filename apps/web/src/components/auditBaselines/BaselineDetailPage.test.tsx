import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '@/lib/i18n';

import BaselineDetailPage from './BaselineDetailPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('./BaselineOverviewTab', () => ({ default: ({ onUpdated }: { onUpdated(): void }) => <div data-testid="baseline-overview-tab" onClick={onUpdated} /> }));
vi.mock('./BaselineComplianceTab', () => ({ default: () => <div data-testid="baseline-compliance-tab" /> }));
vi.mock('./BaselineApplyTab', () => ({ default: () => <div data-testid="baseline-apply-tab" /> }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function renderPage() {
  return render(<I18nextProvider i18n={i18n}><BaselineDetailPage baselineId="bl-1" /></I18nextProvider>);
}

// #7148 (filed in a follow-up comment): at 390px this /audit-baselines/[id]
// tab strip has a milder version of the same overflow — the last tab
// ("Apply") runs into the strip's right border. Moved onto the shared
// OverflowTabs component.
describe('BaselineDetailPage tabs (#7148)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(json({
      data: [{ id: 'bl-1', name: 'CIS Level 1', isActive: true, osType: 'windows', profile: 'workstation' }],
    }));
  });

  it('uses OverflowTabs (a role="tablist" nav)', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('tablist')).toBeInTheDocument());
    expect(screen.getByTestId('baseline-detail-tab-overview')).toBeInTheDocument();
    expect(screen.getByTestId('baseline-overview-tab')).toBeInTheDocument();
  });

  it('switches tabs', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('tablist')).toBeInTheDocument());

    // jsdom reports 0 for offsetWidth/clientWidth, so OverflowTabs collapses
    // every tab past the first behind "More" (see OverflowTabs.tsx
    // computeVisible) — open it to reach later tabs in tests.
    await userEvent.click(screen.getByTestId('baseline-detail-tab-more'));
    await userEvent.click(await screen.findByTestId('baseline-detail-tab-apply'));

    expect(screen.getByTestId('baseline-apply-tab')).toBeInTheDocument();
  });
});

describe('BaselineDetailPage reads that fail', () => {
  const baseline = { id: 'bl-1', name: 'CIS Level 1', isActive: true, osType: 'windows', profile: 'workstation' };
  const status = (code: number) => ({ ok: false, status: code, json: async () => ({}) }) as unknown as Response;
  beforeEach(() => { fetchMock.mockReset(); });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(status(500))],
    ['an answer without a list', () => Promise.resolve(json({}))],
  ])('%s is a fault with a Retry that reads again', async (_name, fault) => {
    fetchMock.mockImplementation(fault);
    renderPage();
    expect(await screen.findByTestId('baseline-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('baseline-not-found')).toBeNull();
    fetchMock.mockResolvedValue(json({ data: [baseline] }));
    await userEvent.click(screen.getByTestId('baseline-failed-retry'));
    expect(await screen.findByTestId('baseline-overview-tab')).toBeInTheDocument();
  });

  it('no access says so, without Retry', async () => {
    fetchMock.mockResolvedValue(status(403));
    renderPage();
    expect(await screen.findByTestId('baseline-failed')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['a list without it', () => json({ data: [] })],
    ['a 404', () => status(404)],
  ])('a baseline that does not exist (%s) leads back to the list, without Retry', async (_name, answer) => {
    fetchMock.mockResolvedValue(answer());
    renderPage();
    expect(await screen.findByTestId('baseline-not-found')).toBeInTheDocument();
    expect(screen.getByTestId('baseline-not-found-home')).toHaveAttribute('href', '/audit-baselines');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps the baseline under a notice when reading it again after a change fails', async () => {
    fetchMock.mockResolvedValue(json({ data: [baseline] }));
    renderPage();
    const changed = await screen.findByTestId('baseline-overview-tab');
    fetchMock.mockResolvedValue(status(500));
    await userEvent.click(changed);
    expect(await screen.findByTestId('baseline-stale')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'CIS Level 1' })).toBeInTheDocument();
  });
});
