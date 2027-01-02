import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import FindingsTab from './FindingsTab';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./RemediationModal', () => ({ default: () => null }));

afterEach(() => { window.location.hash = ''; });
const fetchMock = vi.mocked(fetchWithAuth);

const makeFinding = (id: string, filePath: string) => ({
  id,
  deviceId: 'dev-1',
  deviceName: 'host-1',
  filePath,
  dataType: 'credential',
  patternId: 'aws_access_key',
  risk: 'high',
  confidence: 0.9,
  status: 'open',
  lastSeenAt: '2026-05-21T00:00:00Z',
  createdAt: '2026-05-21T00:00:00Z',
});

const res = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const page = (rows: unknown[]) => ({
  data: rows,
  pagination: { page: 1, limit: 25, total: rows.length, totalPages: 1 },
});

describe('FindingsTab access state + stale rows (#9697)', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
    vi.clearAllMocks();
    fetchMock.mockReset();
  });

  it('shows the no-access state on a 403 instead of a generic fetch error', async () => {
    fetchMock.mockResolvedValue(res({ error: 'Organization access denied' }, 403));
    render(<FindingsTab />);
    expect(await screen.findByText(/You don't have access to this organization/i)).toBeInTheDocument();
    expect(screen.queryByText('Failed to fetch findings')).not.toBeInTheDocument();
  });

  it('clears the previous rows when a later fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(res(page([makeFinding('f1', '/home/u/stale-row.txt')])));
    render(<FindingsTab />);
    expect((await screen.findAllByText('/home/u/stale-row.txt')).length).toBeGreaterThan(0);

    fetchMock.mockResolvedValue(res({ error: 'boom' }, 500));
    fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'high' } });

    expect(await screen.findByTestId('sensitive-findings-state-error')).toHaveTextContent('boom');
    expect(screen.queryByText('/home/u/stale-row.txt')).not.toBeInTheDocument();
  });

  it('drops the previous rows when a later fetch is a 403', async () => {
    fetchMock.mockResolvedValueOnce(res(page([makeFinding('f1', '/home/u/stale-row.txt')])));
    render(<FindingsTab />);
    expect((await screen.findAllByText('/home/u/stale-row.txt')).length).toBeGreaterThan(0);

    fetchMock.mockResolvedValue(res({ error: 'denied' }, 403));
    fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'high' } });

    expect(await screen.findByText(/You don't have access to this organization/i)).toBeInTheDocument();
    expect(screen.queryByText('/home/u/stale-row.txt')).not.toBeInTheDocument();
  });
});

describe('FindingsTab data-type labels (#9683)', () => {
  it('renders PCI / Credentials, not raw lower-case keys', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
      res(page([
        { ...makeFinding('f1', '/a'), dataType: 'pci' },
        { ...makeFinding('f2', '/b'), dataType: 'credential' },
      ]))
    );
    render(<FindingsTab />);
    await screen.findAllByText('/a');
    const rows = screen.getAllByRole('row');
    expect(rows[1]).toHaveTextContent('PCI');
    expect(rows[2]).toHaveTextContent('Credentials');
  });
});

const markFalsePositive = (path: string) => {
  fireEvent.click(screen.getAllByRole('button', { name: `Actions for ${path}` })[0]!);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Mark False Positive' }));
};

describe('FindingsTab quick actions (#9683)', () => {
  const OPEN = page([makeFinding('f1', '/home/u/quick.txt')]);

  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
    vi.clearAllMocks();
    fetchMock.mockReset();
  });

  it('"Accept Risk" says that the risk was accepted', async () => {
    fetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) =>
      String(url) === '/sensitive-data/remediate' && init?.method === 'POST'
        ? res({ success: true })
        : res(OPEN)
    );
    render(<FindingsTab />);
    await screen.findAllByText('/home/u/quick.txt');
    fireEvent.click(screen.getAllByRole('button', { name: 'Accept Risk' })[0]!);

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Risk accepted' }))
    );
  });

  it('"Mark False Positive" in the menu of the row says that it was marked', async () => {
    fetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) =>
      String(url) === '/sensitive-data/remediate' && init?.method === 'POST'
        ? res({ success: true })
        : res(OPEN)
    );
    render(<FindingsTab />);
    await screen.findAllByText('/home/u/quick.txt');
    markFalsePositive('/home/u/quick.txt');

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: 'Marked as false positive' })
      )
    );
  });

  it('failure toasts the server error', async () => {
    fetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) =>
      String(url) === '/sensitive-data/remediate' && init?.method === 'POST'
        ? res({ error: 'Remediation denied' }, 400)
        : res(OPEN)
    );
    render(<FindingsTab />);
    await screen.findAllByText('/home/u/quick.txt');
    markFalsePositive('/home/u/quick.txt');

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Remediation denied' }))
    );
  });
});

describe('FindingsTab device link (F2)', () => {
  it('links the device of a finding to its record', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(res(page([makeFinding('f1', '/home/u/a.txt')])));
    render(<FindingsTab />);
    expect((await screen.findAllByRole('link', { name: 'host-1' }))[0]).toHaveAttribute('href', '/devices/dev-1');
  });
});
