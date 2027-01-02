import '@/lib/i18n';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue({ data: [], pagination: { total: 0 } }),
  }),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
  registerOrgIdProvider: vi.fn(),
}));

import { fetchWithAuth } from '@/stores/auth';
import CisRemediationsTab from './CisRemediationsTab';

describe('CisRemediationsTab status filter select accessible name (#7156)', () => {
  it('gives the status filter select a real accessible name', async () => {
    render(<CisRemediationsTab refreshKey={0} />);
    expect(await screen.findByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });
});

describe('the search box of the CIS remediations', () => {
  it('is wider than the usual one, so that its hint is read whole', async () => {
    render(<CisRemediationsTab refreshKey={0} />);
    expect((await screen.findByTestId('cis-remediations-search')).closest('label')).toHaveClass('sm:w-80');
  });

  // Measured in a browser: 36 letters fit into the field at 360 px, and into 20rem from `sm` up.
  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])('has a hint that fits on a phone: %s', (language) => {
    const file = JSON.parse(readFileSync(join(__dirname, '../../locales', language, 'security.json'), 'utf8'));
    expect(file.cisHardeningCisRemediationsTab.searchPlaceholder.length).toBeLessThanOrEqual(36);
  });
});

describe('CisRemediationsTab device cell (#14760)', () => {
  it('shows the hostname under the display name', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: vi.fn().mockResolvedValue({ pagination: { total: 1 }, data: [{
        id: 'rem-1', deviceId: 'dev-1', deviceHostname: 'fd-01', deviceDisplayName: 'Front desk', checkId: '1.1.1',
        status: 'pending_approval', approvalStatus: 'pending', createdAt: '2026-10-01T00:00:00.000Z',
      }] }),
    } as unknown as Response);
    render(<CisRemediationsTab refreshKey={0} />);
    const table = within(await screen.findByRole('table'));
    expect(table.getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(table.getByText('fd-01')).toHaveAttribute('title', 'fd-01');
  });
});
