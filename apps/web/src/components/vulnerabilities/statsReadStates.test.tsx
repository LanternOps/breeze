import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import VulnerabilityFleetPage from './VulnerabilityFleetPage';
import { answer, FAULTS, reads, serve, settle, type Handler } from '../security/readStatesTestKit';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

const STATS = '/vulnerabilities/stats';
const stats = () => answer({ criticalOpen: 41, kevCveCount: 2, kevDeviceCount: 3, patchReadyFindingCount: 4, acceptedExpiringSoon: 5, totalFindings: 60, lastDetectedAt: null });

describe('The totals of the fleet vulnerabilities', () => {
  it.each(FAULTS)('say that they failed with %s; Retry reads them, and not the table', async (_n, fault) => {
    const routes: Record<string, Handler> = { [STATS]: fault, '/vulnerabilities': () => answer({ items: [], hasMore: false }) };
    serve(fetchWithAuth, routes);
    render(<VulnerabilityFleetPage />);
    const retry = await screen.findByTestId('vuln-stats-retry');
    expect(screen.getByTestId('vuln-stat-critical')).toHaveTextContent('—');
    await settle();
    const all = reads(fetchWithAuth, '/vulnerabilities');
    routes[STATS] = stats;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('vuln-stat-critical')).toHaveTextContent('41'));
    expect(screen.queryByTestId('vuln-stats-error')).toBeNull();
    expect(reads(fetchWithAuth, '/vulnerabilities')).toBe(all + 1);
  });
});
