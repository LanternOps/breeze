import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock, registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));

import DevicePeripheralsTab from './DevicePeripheralsTab';

const NO_EVENTS = 'No peripheral events on this device in the last 24 hours.';
const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const events = (product: string) => ({
  data: [{ id: `e-${product}`, eventType: 'connected', peripheralType: 'storage', product, occurredAt: new Date().toISOString() }],
});
const policies = {
  data: [{ id: 'p-1', name: 'Block storage', source: 'organization', deviceClass: 'storage', action: 'block', targetType: 'site', priority: 1 }],
};
const isEvents = (url: string) => url.startsWith('/peripherals/activity');
const listReads = () => fetchMock.mock.calls.filter(([url]) => isEvents(url as string) && !(url as string).includes('eventType=')).length;

describe('DevicePeripheralsTab, failed read', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it.each([
    ['a 500', () => Promise.resolve(respond(500))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says %s of the events without zeros or "no events", and Retry reads the events and their numbers', async (_name, fail) => {
    let failing = true;
    fetchMock.mockImplementation((url: string) => {
      if (!isEvents(url)) return Promise.resolve(respond(200, policies));
      return failing ? fail() : Promise.resolve(respond(200, events('Stick')));
    });
    render(<DevicePeripheralsTab deviceId="d1" />);
    const error = await screen.findByTestId('device-peripherals-events-error');
    expect(error).toHaveTextContent('The peripheral events could not be loaded');
    expect(await screen.findByText('Block storage')).toBeInTheDocument();
    expect(screen.queryByText(NO_EVENTS)).toBeNull();
    expect(screen.queryAllByText('0')).toHaveLength(0);
    expect(screen.getAllByText('Unknown')).toHaveLength(3);

    failing = false;
    fireEvent.click(screen.getByTestId('device-peripherals-events-error-retry'));
    expect(screen.queryByTestId('device-peripherals-events-error-retry')).toBeNull();
    expect(await screen.findByText('Stick')).toBeInTheDocument();
    expect(listReads()).toBe(2);
    // The two numbers beside the list are read again with it; the policies are not.
    expect(fetchMock.mock.calls.filter(([url]) => !isEvents(url as string))).toHaveLength(1);
    expect(screen.queryByText('Unknown')).toBeNull();
  });

  it('offers Retry for the policies on their own', async () => {
    let failing = true;
    fetchMock.mockImplementation(async (url: string) => {
      if (isEvents(url)) return respond(200, { data: [] });
      return failing ? respond(500) : respond(200, policies);
    });
    render(<DevicePeripheralsTab deviceId="d1" />);
    const retry = await screen.findByTestId('device-peripherals-policies-error-retry');
    expect(screen.queryByText('No active peripheral policies.')).toBeNull();
    failing = false;
    fireEvent.click(retry);
    expect(await screen.findByText('Block storage')).toBeInTheDocument();
    expect(listReads()).toBe(1);
  });

  it('says a refusal without Retry', async () => {
    fetchMock.mockImplementation(async (url: string) => (isEvents(url) ? respond(403) : respond(200, policies)));
    render(<DevicePeripheralsTab deviceId="d1" />);
    expect(await screen.findByTestId('device-peripherals-events-error')).toHaveTextContent(/access/i);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText(NO_EVENTS)).toBeNull();
  });

  it('never shows the events of another device, also when their answer comes late', async () => {
    let answer: (res: Response) => void = () => {};
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('deviceId=d1')) return new Promise<Response>((resolve) => { answer = resolve; });
      return Promise.resolve(isEvents(url) ? respond(500) : respond(200, policies));
    });
    const { rerender } = render(<DevicePeripheralsTab deviceId="d1" />);
    rerender(<DevicePeripheralsTab deviceId="d2" />);
    await screen.findByTestId('device-peripherals-events-error');
    await act(async () => { answer(respond(200, events('Stick'))); });
    expect(screen.queryByText('Stick')).toBeNull();
  });
});
