import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorDevicesLink from './MonitorDevicesLink';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the number of devices a monitor covers (#5289, #14958)', () => {
  it('opens the list of those devices', async () => {
    fetchMock.mockResolvedValue(json({ data: [{ deviceId: 'd1' }, { deviceId: 'd2' }] }));
    const onOpen = vi.fn();
    render(<MonitorDevicesLink monitorId="m1" onOpen={onOpen} />);
    const link = await screen.findByRole('link', { name: 'Devices (2)' });
    expect(link).toHaveAttribute('href', '#activity');
    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('says that no device is covered', async () => {
    fetchMock.mockResolvedValue(json({ data: [] }));
    render(<MonitorDevicesLink monitorId="m1" onOpen={vi.fn()} />);
    expect(await screen.findByText('No devices are covered by this monitor yet.')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('a failed read is said, never as "no devices", and Retry reads again', async () => {
    fetchMock.mockResolvedValue(json({}, 500));
    render(<MonitorDevicesLink monitorId="m1" onOpen={vi.fn()} />);
    expect(await screen.findByText('Failed to load devices')).toBeInTheDocument();
    expect(screen.queryByText('No devices are covered by this monitor yet.')).toBeNull();
    fetchMock.mockResolvedValue(json({ data: [{ deviceId: 'd1' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Devices (1)' })).toBeInTheDocument();
  });

  it('gives no exact number when the answer is as long as it can be', async () => {
    fetchMock.mockResolvedValue(json({ data: Array.from({ length: 1000 }, (_, i) => ({ deviceId: `d${i}` })) }));
    render(<MonitorDevicesLink monitorId="m1" onOpen={vi.fn()} />);
    expect(await screen.findByRole('link', { name: 'Devices (1,000 or more)' })).toBeInTheDocument();
  });
});
