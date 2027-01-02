/** The window of a run that newer runs pushed off its list: its own record is the only place that says how it goes on. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordOrgProvider } from '@/hooks/useRecordOrg';
import DeviceScriptHistory from '../devices/DeviceScriptHistory';
import ScriptExecutionsPage from './ScriptExecutionsPage';
import { json, signIn } from './runListKit';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const OLD = 'Output of the old run';
const run = (id: string, over: Record<string, unknown> = {}) => ({
  id, scriptId: 's1', scriptName: 'Disk Cleanup', scriptIsSystem: false, deviceId: 'd1', deviceHostname: 'front-desk', deviceStatus: 'online',
  status: 'completed', exitCode: 0, stdout: '', startedAt: '2026-08-10T10:00:00.000Z', completedAt: '2026-08-10T10:01:05.000Z',
  createdAt: '2026-08-10T10:00:00.000Z', ...over,
});
const going = { status: 'running', completedAt: null, exitCode: null };
const ended = { stdout: OLD };
/** The record of the old run, as the server has it now. */
let record: Record<string, unknown>;
let recordAnswer: () => Promise<Response>;
/** How many reads of the record are on their way, and how many there were at once at most. */
let [open, most] = [0, 0];
const records = () => fetchMock.mock.calls.filter(([url]) => url === '/scripts/executions/old').length;
/** In steps: React draws at the end of each, and the next wait starts with that. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 250) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 250)); });
};
const dialog = () => within(screen.getByRole('dialog'));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  signIn();
  record = going;
  [open, most] = [0, 0];
  recordAnswer = async () => json(run('old', record));
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string) => {
    const url = String(input);
    // The list has only newer runs.
    if (url.startsWith('/scripts/s1/executions?') || url === '/devices/d1/scripts?output=excerpt') return json({ data: [run('new')], pagination: { total: 51 } });
    if (url === '/scripts/executions/old') {
      open += 1;
      most = Math.max(most, open);
      try { return await recordAnswer(); } finally { open -= 1; }
    }
    if (url === '/scripts/s1') return json({ id: 's1', name: 'Disk Cleanup', language: 'bash', category: 'Care', osTypes: ['linux'], status: 'active' });
    return json({ data: [] });
  });
});
afterEach(() => { vi.useRealTimers(); });

const LISTS = [
  ['the script page', () => { window.location.hash = '#run=old'; render(<ScriptExecutionsPage scriptId="s1" />); }],
  ['the device', () => {
    window.location.hash = '#scripts/old';
    render(
      <RecordOrgProvider value="o1">
        <DeviceScriptHistory deviceId="d1" deviceName="Front Desk" orgId="o1" timezone="UTC" deviceStatus="online" highlightExecutionId="old" />
      </RecordOrgProvider>,
    );
  }],
] as const;
/** The answer takes longer than the 2 s between two reads of the list. */
const slowly = () => {
  recordAnswer = async () => {
    const now = json(run('old', record));
    await new Promise((resolve) => { setTimeout(resolve, 5_000); });
    return now;
  };
};

describe.each(LISTS)('on %s, a run that is not among the rows', (_where, show) => {
  it('shows that it ended also when its record takes longer than the next read of the list', async () => {
    show();
    await pass(100);
    expect(dialog().getByTestId('cancel-execution')).toBeInTheDocument();
    slowly();
    await pass(1_000);
    record = ended;
    await pass(14_000);
    expect(dialog().getByText(OLD)).toBeInTheDocument();
    expect(dialog().queryByTestId('cancel-execution')).toBeNull();
    expect(most).toBe(1);
    const all = records();
    await pass(30_000);
    expect(records()).toBe(all);
  });

  it('stays silent about one failed read, and says after several that the state may be old', async () => {
    show();
    await pass(100);
    let failures = 0;
    recordAnswer = async () => (failures++ === 0 ? json({ error: 'x' }, 500) : json(run('old', record)));
    await pass(5_000);
    expect(failures).toBeGreaterThan(1);
    expect(screen.queryByTestId('execution-details-stale')).toBeNull();

    recordAnswer = async () => json({ error: 'x' }, 500);
    await pass(10_000);
    expect(dialog().getByTestId('execution-details-stale')).toHaveTextContent('may be out of date');
    // What was read before stays.
    expect(dialog().getByTestId('cancel-execution')).toBeInTheDocument();

    record = ended;
    recordAnswer = async () => json(run('old', record));
    fireEvent.click(within(dialog().getByTestId('execution-details-stale')).getByRole('button', { name: 'Retry' }));
    await pass(50);
    expect(dialog().getByText(OLD)).toBeInTheDocument();
    expect(screen.queryByTestId('execution-details-stale')).toBeNull();
  });
});
