import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('./S1ThreatList', () => ({ default: () => <div data-testid="s1-list" /> }));
vi.mock('./HuntressIncidentList', () => ({ default: () => <div data-testid="huntress-list" /> }));
vi.mock('./OtherEdrDetectionList', () => ({ default: () => <div data-testid="other-edr-list" /> }));

import EdrPage from './EdrPage';

const coverage = { orgsWithEdr: 1, partial: false, notes: [] };
const provider = (key: string, label: string) => ({
  provider: key, label, endpoints: 1, linkedEndpoints: 1, unhealthyEndpoints: 0, openDetections: 0, lastDetectionSyncAt: null,
});

function statusResponse(providers: unknown[]) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => ({ data: { providers, coverage } }) } as Response;
}

beforeEach(() => {
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  fetchWithAuth.mockReset();
  window.location.hash = '';
});

describe('EdrPage', () => {
  it('links to Breeze IOC scans (spec §8)', async () => {
    fetchWithAuth.mockResolvedValue(statusResponse([]));
    render(<EdrPage />);
    const link = screen.getByTestId('edr-ioc-scans-link');
    expect(link.getAttribute('href')).toBe('/security/scans');
    expect(link.textContent).toContain('IOC scans');
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
  });

  it('labels the page heading with the edr_framework Beta badge', async () => {
    fetchWithAuth.mockResolvedValue(statusResponse([]));
    render(<EdrPage />);
    const heading = screen.getByRole('heading', { level: 1 });
    expect(within(heading).getByTestId('maturity-badge-edr_framework')).toBeInTheDocument();
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
  });

  it('defaults to the SentinelOne tab and switches to Huntress', async () => {
    fetchWithAuth.mockResolvedValue(statusResponse([]));
    render(<EdrPage />);
    expect(screen.getByTestId('s1-list')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('edr-tab-huntress'));
    expect(screen.getByTestId('huntress-list')).toBeInTheDocument();
    expect(window.location.hash).toBe('#huntress');
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
  });

  it('hides the Other EDR tab when there are zero providers', async () => {
    fetchWithAuth.mockResolvedValue(statusResponse([]));
    render(<EdrPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('edr-tab-other-edr')).not.toBeInTheDocument();
  });

  it('hides the Other EDR tab when the status call fails', async () => {
    fetchWithAuth.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error', json: async () => ({}) } as Response);
    render(<EdrPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('edr-tab-other-edr')).not.toBeInTheDocument();
  });

  it('shows a retryable notice when the status call fails (500)', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error', json: async () => ({}) } as Response);
    render(<EdrPage />);
    expect(await screen.findByTestId('edr-other-status-error')).toBeInTheDocument();
    expect(screen.queryByTestId('edr-tab-other-edr')).not.toBeInTheDocument();
    fetchWithAuth.mockResolvedValueOnce(statusResponse([provider('bitdefender', 'Bitdefender GravityZone')]));
    fireEvent.click(screen.getByTestId('edr-other-status-retry'));
    expect(await screen.findByTestId('edr-tab-other-edr')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('edr-other-status-error')).not.toBeInTheDocument();
  });

  it('hides silently (no notice) on a 403', async () => {
    fetchWithAuth.mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden', json: async () => ({}) } as Response);
    render(<EdrPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('edr-other-status-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('edr-tab-other-edr')).not.toBeInTheDocument();
  });

  it('labels the tab with the provider label when exactly one provider exists', async () => {
    fetchWithAuth.mockResolvedValue(statusResponse([provider('bitdefender', 'Bitdefender GravityZone')]));
    render(<EdrPage />);
    expect(await screen.findByTestId('edr-tab-other-edr')).toHaveTextContent('Bitdefender GravityZone');
  });

  it('labels the tab "Other EDR" when two distinct providers exist', async () => {
    fetchWithAuth.mockResolvedValue(
      statusResponse([provider('bitdefender', 'Bitdefender GravityZone'), provider('acme', 'Acme EDR')]),
    );
    render(<EdrPage />);
    expect(await screen.findByTestId('edr-tab-other-edr')).toHaveTextContent('Other EDR');
  });

  it('keeps the provider label when one provider has several connections', async () => {
    fetchWithAuth.mockResolvedValue(
      statusResponse([provider('bitdefender', 'Bitdefender GravityZone'), provider('bitdefender', 'Bitdefender GravityZone')]),
    );
    render(<EdrPage />);
    expect(await screen.findByTestId('edr-tab-other-edr')).toHaveTextContent('Bitdefender GravityZone');
  });

  it('selects the Other EDR tab from #other-edr', async () => {
    window.location.hash = '#other-edr';
    fetchWithAuth.mockResolvedValue(statusResponse([provider('bitdefender', 'Bitdefender GravityZone')]));
    render(<EdrPage />);
    expect(await screen.findByTestId('other-edr-list')).toBeInTheDocument();
    expect(screen.queryByTestId('s1-list')).not.toBeInTheDocument();
  });

  it('falls back to SentinelOne when #other-edr is set but the tab is hidden', async () => {
    window.location.hash = '#other-edr';
    fetchWithAuth.mockResolvedValue(statusResponse([]));
    render(<EdrPage />);
    expect(await screen.findByTestId('s1-list')).toBeInTheDocument();
    expect(screen.queryByTestId('other-edr-list')).not.toBeInTheDocument();
  });
});
