import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock }));

import { DeviceOneDriveTab } from './DeviceOneDriveTab';

const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const state = (version: string) => ({
  state: {
    deviceId: 'd1', signedIn: true, oneDriveVersion: version, filesOnDemandOn: true, kfmFolderStates: {},
    mountedLibraries: [], entitledLibraries: [], driftEntries: [], lastReportedAt: '2026-07-01T00:00:00Z',
  },
});

describe('DeviceOneDriveTab, failed read', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it.each([
    ['a 500', () => Promise.resolve(respond(500, { error: 'boom' }))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says %s with Retry, and Retry shows the state', async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    render(<DeviceOneDriveTab deviceId="d1" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const error = screen.getByTestId('device-onedrive-error');
    expect(error).toHaveTextContent('The OneDrive state could not be loaded');
    expect(error).not.toHaveTextContent('Failed to fetch');
    expect(screen.queryByTestId('device-onedrive-empty')).toBeNull();

    fetchMock.mockResolvedValueOnce(respond(200, state('24.1')));
    fireEvent.click(retry);
    expect(screen.queryByTestId('device-onedrive-error-retry')).toBeNull();
    expect(await screen.findByTestId('device-onedrive-version')).toHaveTextContent('24.1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never shows the state of another device, also when its answer comes late', async () => {
    let answer: (res: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const { rerender } = render(<DeviceOneDriveTab deviceId="d1" />);
    fetchMock.mockResolvedValueOnce(respond(500));
    rerender(<DeviceOneDriveTab deviceId="d2" />);
    await screen.findByTestId('device-onedrive-error');
    await act(async () => { answer(respond(200, state('24.1'))); });
    expect(screen.queryByTestId('device-onedrive-version')).toBeNull();
    expect(screen.getByTestId('device-onedrive-error')).toBeInTheDocument();
  });
});
