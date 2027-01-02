import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptAdmissionResult } from '@breeze/shared';
import '@/lib/i18n';
import { choose, menuOf } from './runListKit';
import ScriptExecutionsPage from './ScriptExecutionsPage';
import { useAuthStore } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// jsdom applies no CSS: with the phone cards each row would be there twice.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('./ScriptExecutionModal', () => ({
  default: ({ onExecute, initialDeviceIds }: {
    onExecute: (id: string, devices: string[], parameters: object, runAs: string) => Promise<ScriptAdmissionResult>;
    initialDeviceIds?: string[];
  }) => (
    <div data-testid="run-dialog" data-devices={(initialDeviceIds ?? []).join()}>
      <button type="button" onClick={() => void onExecute('s1', ['d1', 'd2'], {}, 'system')}>Run on two</button>
    </div>
  ),
}));

const script = { id: 's1', name: 'Disk Cleanup', language: 'bash', category: 'Maintenance', osTypes: ['linux'], status: 'active' };
const row = (id: string, over: object = {}) => ({
  id, scriptId: 's1', scriptName: 'Disk Cleanup', deviceId: 'd1', deviceHostname: `host-${id}`,
  status: 'completed', startedAt: '2026-08-10T10:00:00.000Z', completedAt: '2026-08-10T10:00:05.000Z', exitCode: 0, ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let details: Record<string, () => Response>;
let admissions: string[];

beforeEach(() => {
  window.location.hash = '';
  vi.mocked(navigateTo).mockClear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  details = { near: () => json({ ...row('near'), stdout: 'NEAR OUT' }), far: () => json({ ...row('far'), stdout: 'FAR OUT' }) };
  admissions = ['admitted', 'admitted'];
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return json({
        requestId: 'r', status: 'queued',
        targets: admissions.map((admission, i) => ({ requestedDeviceId: `d${i + 1}`, admission, executionId: admission === 'admitted' ? `n${i}` : undefined })),
      }, 201);
    }
    if (url === '/scripts/s1') return json({ script });
    if (url.startsWith('/scripts/s1/executions')) return json({ data: [row('near')], pagination: { total: 1 } });
    const id = url.match(/^\/scripts\/executions\/(.+)$/)?.[1];
    return id && details[id] ? details[id]() : json({ error: 'not found' }, 404);
  });
});

const show = async () => { render(<ScriptExecutionsPage scriptId="s1" />); await screen.findByText('host-near'); };

describe('Run again', () => {
  it('is not offered while the script itself could not be read', async () => {
    const answer = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => (url === '/scripts/s1' ? json({}, 500) : answer(url, init)));
    await show();
    await screen.findByTestId('script-unread');
    expect(menuOf('near')).toEqual([]);
  });

  it('is offered when it was read', async () => {
    await show();
    await screen.findByRole('button', { name: 'Run Script' });
    expect(menuOf('near').map((entry) => entry.textContent)).toEqual(['Run again']);
  });
});

describe('the open run in the address', () => {
  it('is written when a run opens and goes when it closes', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: /^View details/ }));
    expect(await screen.findByText('NEAR OUT')).toBeInTheDocument();
    expect(window.location.hash).toBe('#size=50&run=near');
    fireEvent.click(screen.getByText('Close'));
    expect(window.location.hash).toBe('#size=50');
    expect(screen.queryByText('NEAR OUT')).toBeNull();
  });

  it('opens the run of a link, also one that is not on this page of the list', async () => {
    window.location.hash = '#run=far';
    await show();
    expect(await screen.findByText('FAR OUT')).toBeInTheDocument();
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => url === '/scripts/executions/far')).toHaveLength(1);
  });

  it('says so when the run of a link cannot be read, and tries again', async () => {
    window.location.hash = '#run=far';
    const works = details.far!;
    details.far = () => json({}, 500);
    await show();
    const notice = await screen.findByTestId('script-run-unread');
    expect(notice).toHaveTextContent('The run of this link could not be opened.');
    details.far = works;
    fireEvent.click(notice.querySelector('button')!);
    expect(await screen.findByText('FAR OUT')).toBeInTheDocument();
    expect(screen.queryByTestId('script-run-unread')).toBeNull();
  });

  it('does not open a run of another script', async () => {
    window.location.hash = '#run=far';
    details.far = () => json({ ...row('far', { scriptId: 's2' }), stdout: 'FAR OUT' });
    await show();
    expect(await screen.findByTestId('script-run-unread')).toBeInTheDocument();
    expect(screen.queryByText('FAR OUT')).toBeNull();
  });

  it('follows the address when it changes to no run', async () => {
    window.location.hash = '#run=far';
    await show();
    await screen.findByText('FAR OUT');
    window.location.hash = '';
    await waitFor(() => expect(screen.queryByText('FAR OUT')).toBeNull());
  });
});

describe('starting runs from the list of runs', () => {
  it('opens the run dialog for the device of the row', async () => {
    await show();
    await choose('near', 'Run again');
    expect(screen.getByTestId('run-dialog')).toHaveAttribute('data-devices', 'd1');
  });

  it('stays, with the reasons on screen, when a part of the devices was refused', async () => {
    admissions = ['admitted', 'rejected'];
    await show();
    fireEvent.click(screen.getByText('Run Script'));
    const before = fetchWithAuthMock.mock.calls.length;
    fireEvent.click(screen.getByText('Run on two'));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThanOrEqual(before + 2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByTestId('run-dialog')).toBeInTheDocument();
  });

  it('goes on to the runs when every device took it', async () => {
    await show();
    fireEvent.click(screen.getByText('Run Script'));
    fireEvent.click(screen.getByText('Run on two'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
  });
});
