import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, registerOrgIdProvider: vi.fn(), fetchWithAuth: fetchWithAuthMock };
});
// jsdom applies no CSS: with the phone cards each row would be there twice.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { openDetails, rowIds } from '../scripts/runListKit';

const { default: DeviceScriptHistory } = await import('./DeviceScriptHistory');

const DEVICE_ID = 'device-1';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

// API order is newest-first, but the grouping must not depend on it.
const rows = [
  {
    id: 'inv-new', scriptId: 'script-inv', scriptName: 'Collect Inventory', status: 'failed',
    stdout: 'step 1\nstep 2 failed: disk offline', stderr: '', errorMessage: 'boom',
    startedAt: '2026-02-10T00:00:00.000Z', completedAt: '2026-02-10T00:00:05.000Z',
  },
  {
    id: 'onb-1', scriptId: 'script-onb', scriptName: 'Onboarding', status: 'completed',
    stdout: 'all good', startedAt: '2026-02-09T00:00:00.000Z', completedAt: '2026-02-09T00:00:02.000Z',
  },
  {
    id: 'inv-old', scriptId: 'script-inv', scriptName: 'Collect Inventory', status: 'completed',
    stdout: 'old run ok', startedAt: '2026-02-08T00:00:00.000Z', completedAt: '2026-02-08T00:00:03.000Z',
  },
];

function mockHistory(data: Array<Record<string, unknown>> = rows) {
  fetchWithAuthMock.mockImplementation(async (input: string) => {
    if (String(input) === `/devices/${DEVICE_ID}/scripts?output=excerpt`) return jsonResponse({ data });
    const opened = data.find((row) => String(input) === `/scripts/executions/${row.id}`);
    return opened ? jsonResponse(opened) : jsonResponse({}, 404);
  });
}

async function renderTab(props: { highlightExecutionId?: string } = {}) {
  render(<DeviceScriptHistory deviceId={DEVICE_ID} deviceName="Front Desk" timezone="UTC" {...props} />);
  await waitFor(() => expect(screen.queryByTestId('device-script-runs-state-loading')).toBeNull());
}

describe('DeviceScriptHistory per-script latest-result view (#7413)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    mockHistory();
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('defaults to one row per script showing its newest status and output excerpt', async () => {
    await renderTab();

    const inv = screen.getByTestId('device-script-runs-table-row-inv-new');
    expect(within(inv).getByText('Collect Inventory')).toBeTruthy();
    expect(within(inv).getByTestId('execution-status-inv-new').textContent).toMatch(/failed/i);
    expect(screen.getByTestId('device-script-runs-table-row-inv-new')).toHaveTextContent('step 2 failed: disk offline');

    const onb = screen.getByTestId('device-script-runs-table-row-onb-1');
    expect(within(onb).getByTestId('execution-status-onb-1').textContent).toMatch(/completed/i);

    // one row per script, not per execution
    expect(rowIds()).toEqual(['inv-new', 'onb-1']);
  });

  it('links a script to its record, and names one that was deleted as text', async () => {
    mockHistory([{ ...rows[0]!, scriptIsSystem: false }, { ...rows[1]!, scriptIsSystem: null }]);
    await renderTab();
    expect(screen.getByRole('link', { name: 'Collect Inventory' })).toHaveAttribute('href', '/scripts/script-inv');
    expect(screen.queryByRole('link', { name: 'Onboarding' })).toBeNull();
    fireEvent.click(screen.getByTestId('device-scripts-view-all'));
    expect(screen.getByRole('link', { name: 'Collect Inventory' })).toHaveAttribute('href', '/scripts/script-inv');
  });

  it('says that older runs are left out when the server sent all it sends', async () => {
    mockHistory(Array.from({ length: 50 }, (_, i) => ({ ...rows[0]!, id: `run-${i}` })));
    await renderTab();
    expect(screen.getByText('The newest 50 script runs are shown; older runs are not listed here.')).toBeInTheDocument();
  });

  it('expands a script into its full run history and opens a run from it', async () => {
    await renderTab();

    fireEvent.click(screen.getByTestId('device-script-latest-toggle-script-inv'));

    // Its older runs follow it, above the next script.
    expect(rowIds()).toEqual(['inv-new', 'inv-old', 'onb-1']);

    await openDetails('inv-old');
    expect(within(await screen.findByRole('dialog')).getByText('old run ok')).toBeTruthy();
    fireEvent.click(screen.getByText('Close'));

    fireEvent.click(screen.getByTestId('device-script-latest-toggle-script-inv'));
    expect(rowIds()).toEqual(['inv-new', 'onb-1']);
  });

  it('keeps the chronological view as a second view, toggled through the hash', async () => {
    await renderTab();

    fireEvent.click(screen.getByTestId('device-scripts-view-all'));

    await waitFor(() => expect(window.location.hash).toBe('#scripts/view=all'));
    expect(rowIds()).toEqual(['inv-new', 'onb-1', 'inv-old']);
    expect(screen.getByTestId('execution-status-inv-new')).toBeTruthy();
    expect(screen.getByTestId('execution-status-onb-1')).toBeTruthy();
    expect(screen.getByTestId('execution-status-inv-old')).toBeTruthy();

    fireEvent.click(screen.getByTestId('device-scripts-view-latest'));
    await waitFor(() => expect(window.location.hash).toBe('#scripts/view=latest'));
    expect(rowIds()).toHaveLength(2);
  });

  it('opens straight into the chronological view for #scripts/view=all', async () => {
    window.location.hash = '#scripts/view=all';
    await renderTab();
    expect(rowIds()).toEqual(['inv-new', 'onb-1', 'inv-old']);
    expect(screen.getByTestId('execution-status-inv-old')).toBeTruthy();
  });

  it('shows the chronological view when a post-run redirect highlights an execution', async () => {
    await renderTab({ highlightExecutionId: 'inv-old' });
    expect(screen.getByTestId('execution-status-inv-old')).toBeTruthy();
  });

  it('shows the empty state when there is no history', async () => {
    mockHistory([]);
    await renderTab();
    expect(screen.getByText(/No script executions reported/i)).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('keeps a script expanded and updates its latest result after a refresh', async () => {
    await renderTab();
    fireEvent.click(screen.getByTestId('device-script-latest-toggle-script-inv'));

    mockHistory([
      { id: 'inv-newest', scriptId: 'script-inv', scriptName: 'Collect Inventory', status: 'completed', stdout: 'recovered', startedAt: '2026-02-11T00:00:00.000Z' },
      ...rows,
    ]);
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));

    await waitFor(() => expect(screen.getByTestId('device-script-runs-table-row-inv-newest')).toHaveTextContent('recovered'));
    expect(screen.getByTestId('execution-status-inv-newest').textContent).toMatch(/completed/i);
    expect(rowIds()).toEqual(['inv-newest', 'inv-new', 'inv-old', 'onb-1']);
  });

  it('does not merge unnamed runs without a script identity', async () => {
    mockHistory([
      { id: 'u1', status: 'completed', stdout: 'one', startedAt: '2026-02-02T00:00:00.000Z' },
      { id: 'u2', status: 'failed', stdout: 'two', startedAt: '2026-02-01T00:00:00.000Z' },
    ]);
    await renderTab();
    expect(rowIds()).toHaveLength(2);
  });

  it('groups runs without a scriptId by script name', async () => {
    mockHistory([
      { id: 'a', scriptName: 'Adhoc', status: 'completed', stdout: 'first', startedAt: '2026-02-01T00:00:00.000Z' },
      { id: 'b', scriptName: 'Adhoc', status: 'completed', stdout: 'second', startedAt: '2026-02-02T00:00:00.000Z' },
    ]);
    await renderTab();
    expect(rowIds()).toHaveLength(1);
    expect(screen.getByTestId('device-script-runs-table-row-b')).toHaveTextContent('second');
  });
});

// #9935 — a catalog script and its imported org copy share a name; once both
// have run on the device the tab lists two identical rows unless each says
// where the script comes from.
describe('DeviceScriptHistory script source badge (#9935)', () => {
  const sameNameRows = [
    {
      id: 'run-sys', scriptId: 'script-sys', scriptName: 'Flush DNS Cache', status: 'completed',
      scriptIsSystem: true, scriptOrgId: null, scriptPartnerId: null,
      startedAt: '2026-02-10T00:00:00.000Z', completedAt: '2026-02-10T00:00:01.000Z',
    },
    {
      id: 'run-org', scriptId: 'script-org', scriptName: 'Flush DNS Cache', status: 'completed',
      scriptIsSystem: false, scriptOrgId: 'org-a', scriptPartnerId: null,
      startedAt: '2026-02-09T00:00:00.000Z', completedAt: '2026-02-09T00:00:01.000Z',
    },
    {
      id: 'run-ptn', scriptId: 'script-ptn', scriptName: 'Flush DNS Cache', status: 'completed',
      scriptIsSystem: false, scriptOrgId: null, scriptPartnerId: 'partner-a',
      startedAt: '2026-02-08T12:00:00.000Z', completedAt: '2026-02-08T12:00:01.000Z',
    },
    {
      // Script since deleted: the left join yields no ownership fields.
      id: 'run-gone', scriptId: 'script-gone', scriptName: null, status: 'completed',
      scriptIsSystem: null, scriptOrgId: null, scriptPartnerId: null,
      startedAt: '2026-02-08T00:00:00.000Z', completedAt: '2026-02-08T00:00:01.000Z',
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    mockHistory(sameNameRows);
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('badges each per-script row with its source in the latest view', async () => {
    await renderTab();
    expect(screen.getByTestId('script-run-source-run-sys').textContent).toBe('System');
    expect(screen.getByTestId('script-run-source-run-org').textContent).toBe('Organization');
    expect(screen.getByTestId('script-run-source-run-ptn').textContent).toBe('Partner-wide');
    expect(screen.queryByTestId('script-run-source-run-gone')).toBeNull();
  });

  it('does not repeat the badge on the runs nested under an expanded script', async () => {
    mockHistory([
      { ...sameNameRows[0], id: 'run-sys-new' },
      { ...sameNameRows[0], id: 'run-sys-old', startedAt: '2026-02-09T00:00:00.000Z' },
    ]);
    await renderTab();
    fireEvent.click(screen.getByTestId('device-script-latest-toggle-script-sys'));
    await screen.findByTestId('device-script-runs-table-row-run-sys-old');

    expect(screen.getByTestId('script-run-source-run-sys-new').textContent).toBe('System');
    expect(screen.queryByTestId('script-run-source-run-sys-old')).toBeNull();
    expect(screen.getAllByText('System')).toHaveLength(1);
  });

  it('badges each execution row with its source in the all-runs view', async () => {
    window.location.hash = '#scripts/view=all';
    await renderTab();
    expect(screen.getByTestId('script-run-source-run-sys').textContent).toBe('System');
    expect(screen.getByTestId('script-run-source-run-org').textContent).toBe('Organization');
    expect(screen.getByTestId('script-run-source-run-ptn').textContent).toBe('Partner-wide');
    expect(screen.queryByTestId('script-run-source-run-gone')).toBeNull();
  });
});
