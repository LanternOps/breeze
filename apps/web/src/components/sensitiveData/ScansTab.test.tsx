import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ScansTab from './ScansTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('./CreateScanModal', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeScan = (id: string, summary: Record<string, unknown>) => ({
  id,
  orgId: 'org-1',
  deviceId: 'dev-1',
  deviceName: `host-${id}`,
  policyId: null,
  status: 'completed',
  startedAt: '2026-05-21T00:00:00Z',
  completedAt: '2026-05-21T00:05:00Z',
  summary,
  createdAt: '2026-05-21T00:00:00Z',
});

describe('ScansTab findings column (#9682)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('renders summary.findings.total and falls back to "-" when absent', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          makeScan('a', { findings: { total: 42 } }),
          makeScan('b', {}),
          makeScan('z', { findings: { total: 0 } }),
        ],
      }),
    } as Response);

    render(<ScansTab />);

    await waitFor(() => expect(screen.getAllByText('host-a').length).toBeGreaterThan(0));
    const cellsA = screen.getAllByText('host-a')[0]!.closest('tr')!.querySelectorAll('td');
    const cellsB = screen.getAllByText('host-b')[0]!.closest('tr')!.querySelectorAll('td');
    const findingsText = (cells: NodeListOf<Element>) =>
      Array.from(cells).map((c) => c.textContent?.trim());
    expect(findingsText(cellsA)).toContain('42');
    expect(findingsText(cellsB)).toContain('-');
    expect(findingsText(cellsB)).not.toContain('42');
    // A genuine zero must render as 0, not the "-" placeholder.
    const cellsZ = screen.getAllByText('host-z')[0]!.closest('tr')!.querySelectorAll('td');
    expect(findingsText(cellsZ)).toContain('0');
  });
});

describe('ScansTab device link (F2)', () => {
  it('links the device of a scan to its record, by its short id when there is no name', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: [makeScan('a', {}), { ...makeScan('b', {}), deviceId: 'abcdef12-3456', deviceName: undefined }],
      }),
    } as Response);
    render(<ScansTab />);
    expect((await screen.findAllByRole('link', { name: 'host-a' }))[0]).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getAllByRole('link', { name: 'abcdef12' })[0]).toHaveAttribute('href', '/devices/abcdef12-3456');
  });
});
