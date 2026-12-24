import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

import { DeviceVulnerabilitiesTab } from './DeviceVulnerabilitiesTab';

const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const software = (name: string) => ({
  groups: [{ groupKey: `sw:${name}`, name, cveCount: 1, patchReadyFindingCount: 0, worstSeverity: 'high' }],
  findings: [],
  stats: { openTotal: 7, critical: 0, high: 7, medium: 0, low: 0, unscored: 0, kevFindingCount: 0, patchReadyFindingCount: 0 },
});

describe('DeviceVulnerabilitiesTab, failed read', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it.each([
    ['a 500', () => Promise.resolve(respond(500))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says %s with Retry, without zeros or the empty text', async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    render(<DeviceVulnerabilitiesTab deviceId="d1" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByTestId('device-vulnerabilities-error')).toHaveTextContent('The vulnerabilities could not be loaded');
    expect(screen.queryByTestId('device-vulnerabilities-empty')).toBeNull();
    expect(screen.queryAllByText('0')).toHaveLength(0);

    fetchMock.mockResolvedValueOnce(respond(200, software('Chrome')));
    fireEvent.click(retry);
    expect(screen.queryByTestId('device-vulnerabilities-error-retry')).toBeNull();
    expect(await screen.findByText('Chrome')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('says a refusal without Retry', async () => {
    fetchMock.mockResolvedValue(respond(403));
    render(<DeviceVulnerabilitiesTab deviceId="d1" />);
    expect(await screen.findByTestId('device-vulnerabilities-error')).toHaveTextContent(/access/i);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('drops the rows of another filter when the new read fails, and keeps the filter', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, software('Chrome')));
    render(<DeviceVulnerabilitiesTab deviceId="d1" />);
    await screen.findByText('Chrome');
    fetchMock.mockResolvedValueOnce(respond(500));
    fireEvent.change(screen.getByTestId('vulnerability-device-status-filter'), { target: { value: 'accepted' } });
    expect(screen.queryByText('Chrome')).toBeNull();
    await screen.findByTestId('device-vulnerabilities-error');
    expect(screen.getByTestId('vulnerability-device-status-filter')).toHaveValue('accepted');
  });

  it('ignores the late answer of an earlier filter', async () => {
    let answer: (res: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    render(<DeviceVulnerabilitiesTab deviceId="d1" />);
    fetchMock.mockResolvedValueOnce(respond(200, software('Firefox')));
    fireEvent.change(screen.getByTestId('vulnerability-device-status-filter'), { target: { value: 'all' } });
    await screen.findByText('Firefox');
    await act(async () => { answer(respond(200, software('Chrome'))); });
    await waitFor(() => expect(screen.getByText('Firefox')).toBeInTheDocument());
    expect(screen.queryByText('Chrome')).toBeNull();
  });

  it('an action that ends after the filter changed reads the filter on screen', async () => {
    const accepted = {
      ...software('Chrome'),
      groups: [{ ...software('Chrome').groups[0], groupKey: 'k1' }],
      findings: [{ id: 'v1', groupKey: 'k1', cveId: 'CVE-1', status: 'accepted', severity: 'high', patchAvailable: false }],
    };
    let endAction: (res: Response) => void = () => {};
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { endAction = resolve; });
      return Promise.resolve(respond(200, url.includes('status=accepted') ? accepted : software('Firefox')));
    });
    render(<DeviceVulnerabilitiesTab deviceId="d1" />);
    await screen.findByText('Firefox');
    fireEvent.change(screen.getByTestId('vulnerability-device-status-filter'), { target: { value: 'accepted' } });
    fireEvent.click(await screen.findByTestId('vuln-group-toggle-k1'));
    fireEvent.click((await screen.findAllByTestId('reopen-v1'))[0]!);
    fireEvent.change(screen.getByTestId('vulnerability-device-status-filter'), { target: { value: 'all' } });
    await screen.findByText('Firefox');
    await act(async () => { endAction(respond(200, { success: true, data: {} })); });
    await waitFor(() => expect(screen.getByText('Firefox')).toBeInTheDocument());
    expect(screen.queryByText('Chrome')).toBeNull();
    expect(String(fetchMock.mock.calls.at(-1)![0])).not.toContain('status=accepted');
  });
});
