import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock }));
vi.mock('../shared/MaturityBadge', () => ({ default: () => null }));

import DevicePlaybookHistory from './DevicePlaybookHistory';

const EMPTY = 'No playbook executions found for this device.';
const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const runs = (name: string) => ({
  executions: [{
    execution: { id: `run-${name}`, status: 'completed', currentStepIndex: 0, steps: [], rollbackExecuted: false, triggeredBy: 'ai', createdAt: '2026-07-01T00:00:00Z' },
    playbook: { id: 'p', name, category: 'disk' },
    device: null,
  }],
});

describe('DevicePlaybookHistory, failed read', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it.each([
    ['a 500', () => Promise.resolve(respond(500))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says %s in place of "no runs", and Retry shows the runs', async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    render(<DevicePlaybookHistory deviceId="d1" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByTestId('device-playbook-history-error')).toHaveTextContent('The playbook history could not be loaded');
    expect(screen.queryByText(EMPTY)).toBeNull();

    fetchMock.mockResolvedValueOnce(respond(200, runs('Free disk space')));
    fireEvent.click(retry);
    expect(screen.queryByTestId('device-playbook-history-error-retry')).toBeNull();
    expect(await screen.findByText('Free disk space')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('says a refusal without Retry', async () => {
    fetchMock.mockResolvedValue(respond(403));
    render(<DevicePlaybookHistory deviceId="d1" />);
    expect(await screen.findByTestId('device-playbook-history-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('keeps the empty text for a read that worked', async () => {
    fetchMock.mockResolvedValue(respond(200, { executions: [] }));
    render(<DevicePlaybookHistory deviceId="d1" />);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  });

  it('never shows the runs of another device, also when their answer comes late', async () => {
    let answer: (res: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const { rerender } = render(<DevicePlaybookHistory deviceId="d1" />);
    fetchMock.mockResolvedValueOnce(respond(500));
    rerender(<DevicePlaybookHistory deviceId="d2" />);
    await screen.findByTestId('device-playbook-history-error');
    await act(async () => { answer(respond(200, runs('Free disk space'))); });
    expect(screen.queryByText('Free disk space')).toBeNull();
  });
});

describe('DevicePlaybookHistory, more runs than are shown', () => {
  const many = (count: number) => ({ executions: Array.from({ length: count }, (_, i) => ({ ...runs(`Run ${i}`).executions[0]!, execution: { ...runs('x').executions[0]!.execution, id: `r${i}` } })) });
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('says that older runs are left out', async () => {
    fetchMock.mockImplementation(async (url: string) => respond(200, many(Math.min(80, Number(new URLSearchParams(url.split('?')[1]).get('limit'))))));
    render(<DevicePlaybookHistory deviceId="d1" />);
    expect(await screen.findByText('The newest 50 playbook runs are shown. There are more.')).toBeInTheDocument();
    expect(screen.getAllByText(/^Run \d+$/)).toHaveLength(50);
  });

  it('says nothing when exactly the shown ones exist', async () => {
    fetchMock.mockResolvedValue(respond(200, many(50)));
    render(<DevicePlaybookHistory deviceId="d1" />);
    await screen.findByText('Run 49');
    expect(screen.queryByText(/There are more/)).toBeNull();
  });
});
