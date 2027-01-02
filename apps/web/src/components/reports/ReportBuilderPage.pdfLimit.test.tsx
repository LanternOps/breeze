import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import ReportBuilderPage from './ReportBuilderPage';
import { exportReport } from './reportExport';
import { showToast } from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: Record<string, unknown>) => unknown) => selector({}), { getState: () => ({}) }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./reportExport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reportExport')>()),
  exportReport: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-a', organizations: [], organizationsLoaded: true, error: null });
  const generated = { type: 'software_inventory', format: 'pdf', generatedAt: '2026-12-05T00:00:00Z', data: { rows: [{ hostname: 'adhoc-host-1' }] } };
  vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, status: 200, json: async () => generated } as unknown as Response);
});

it('hands the device groups of the report on to the file', async () => {
  const deviceGroups = [{ name: 'Servers', evaluationState: 'current', evaluatedAt: null, static: true }];
  vi.mocked(fetchWithAuth).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ type: 'device_inventory', format: 'csv', generatedAt: '2026-12-05T00:00:00Z', data: { rows: [{ hostname: 'adhoc-host-1' }], deviceGroups } }),
  } as unknown as Response);
  vi.mocked(exportReport).mockResolvedValue('csv');
  render(<ReportBuilderPage />);
  fireEvent.click(await screen.findByTestId('report-builder-submit'));
  await screen.findByText('adhoc-host-1');
  fireEvent.click(screen.getByRole('button', { name: /pdf/i }));
  await waitFor(() => expect(exportReport).toHaveBeenCalledWith([{ hostname: 'adhoc-host-1' }], expect.objectContaining({ deviceGroups })));
});

it('hands the name of the organization the report is of on to the file', async () => {
  useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Acme Corp' }, { id: 'org-b', name: 'Globex' }] as never });
  render(<ReportBuilderPage />);
  fireEvent.click(await screen.findByTestId('report-builder-submit'));
  await screen.findByText('adhoc-host-1');
  fireEvent.click(screen.getByRole('button', { name: /pdf/i }));
  await waitFor(() => expect(exportReport).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orgName: 'Acme Corp' })));
});

it.each([['csv', 1], ['pdf', 0]] as const)('a PDF export that saved %s shows %i note', async (saved, notes) => {
  vi.mocked(exportReport).mockResolvedValue(saved);
  render(<ReportBuilderPage />);
  fireEvent.click(await screen.findByTestId('report-builder-submit'));
  await screen.findByText('adhoc-host-1');
  vi.mocked(showToast).mockClear();

  fireEvent.click(screen.getByRole('button', { name: /pdf/i }));
  await waitFor(() => expect(exportReport).toHaveBeenCalledOnce());
  await waitFor(() => expect(showToast).toHaveBeenCalledTimes(notes));
  if (notes) expect(showToast).toHaveBeenCalledWith({ type: 'info', message: expect.stringContaining('too large for a PDF') });
});
