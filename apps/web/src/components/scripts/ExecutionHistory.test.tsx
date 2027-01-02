import '@/lib/i18n';
import { screen, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { formatDuration, type ScriptExecution } from './scriptRun';
import { applyLocale } from '@/lib/i18n';
import { openDetails, rowIds, rows as bodyRows, showScriptRuns, signIn, sortBy } from './runListKit';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()), registerOrgIdProvider: vi.fn(), fetchWithAuth: fetchMock,
}));
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));

// Search, period and sorting live in the address.
beforeEach(() => { window.location.hash = ''; signIn(); });
const show = (runs: ScriptExecution[], total?: number) => showScriptRuns(fetchMock, runs, total);

// The list endpoint omits `scriptName` on some rows and the device join can be
// null, so both fields arrive as undefined/null in production payloads. Typed
// as ScriptExecution deliberately via a cast: the type claims they're required,
// the API does not honour that — which is exactly the regression under test.
const rows = [
  {
    id: 'e1',
    scriptId: 's1',
    scriptName: 'Disk Cleanup',
    deviceId: 'd1',
    deviceHostname: 'alpha-01',
    status: 'completed',
    startedAt: '2026-08-10T10:00:00.000Z',
    duration: 12,
    exitCode: 0,
  },
  {
    id: 'e2',
    scriptId: 's2',
    // scriptName omitted entirely by the API
    deviceId: 'd2',
    deviceHostname: 'beta-02',
    status: 'failed',
    startedAt: '2026-08-10T11:00:00.000Z',
    duration: 3,
    exitCode: 1,
  },
  {
    id: 'e3',
    scriptId: 's3',
    scriptName: 'Patch Report',
    deviceId: 'd3',
    deviceHostname: null, // device join came back null
    status: 'running',
    startedAt: '2026-08-10T12:00:00.000Z',
  },
] as unknown as ScriptExecution[];

describe('ExecutionHistory filter selects accessible name (#7156)', () => {
  it('gives the status and date-range filter selects a real accessible name', async () => {
    await show(rows);

    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Date range' })).toBeInTheDocument();
  });
});

describe('ExecutionHistory', () => {
  it('shows the device of each run as a link to the device record', async () => {
    await show(rows);
    expect(screen.getByRole('link', { name: 'alpha-01' })).toHaveAttribute('href', '/devices/d1');
  });

  it('filters on a search term without throwing when scriptName or deviceHostname is missing', async () => {
    await show(rows);

    const search = screen.getByPlaceholderText('Search this page…');
    // Unguarded `.toLowerCase()` on the undefined scriptName of row e2 throws a
    // TypeError out of the filter useMemo, killing the whole render.
    fireEvent.change(search, { target: { value: 'alpha' } });

    expect(rowIds()).toEqual(['e1']);
  });

  it('matches on the device hostname of a row whose script name is missing', async () => {
    await show(rows);

    fireEvent.change(screen.getByPlaceholderText('Search this page…'), { target: { value: 'beta' } });

    expect(rowIds()).toEqual(['e2']);
  });

  it('finds nothing (rather than throwing) for a term no row matches', async () => {
    await show(rows);

    fireEvent.change(screen.getByPlaceholderText('Search this page…'), { target: { value: 'zzz-nomatch' } });

    expect(screen.getByText(/No executions found/i)).toBeInTheDocument();
  });

  it('sorts by device with a null device hostname present', async () => {
    await show(rows);
    sortBy('Device');
    expect(rowIds()).toEqual(['e3', 'e1', 'e2']);
    sortBy('Device');
    expect(rowIds()).toEqual(['e2', 'e1', 'e3']);
  });

  it('opens the run whose View details is pressed', async () => {
    await show(rows);
    await openDetails('e1');
    expect(screen.getByRole('dialog', { name: 'Execution Details' })).toHaveTextContent('alpha-01');
  });

  // axe (nested-interactive): the row carried role="button" + tabIndex while
  // containing real <button> controls (Cancel, View details) — a screen
  // reader has no way to represent an interactive element nested inside
  // another interactive element. The buttons are the only controls now.
  it('does not expose the row itself as an interactive control', async () => {
    await show(rows);

    for (const row of bodyRows()) {
      expect(row).not.toHaveAttribute('role', 'button');
      expect(within(row).getByRole('button', { name: /^View details/ })).toBeInTheDocument();
    }
  });
});

describe('ExecutionHistory device display name (#14316)', () => {
  const named = [
    { ...rows[0], deviceDisplayName: 'Front Desk PC' },
    { ...rows[1], deviceDisplayName: null },
  ] as unknown as ScriptExecution[];

  it('shows the display name when set and the hostname when not', async () => {
    await show(named);
    expect(screen.getByRole('link', { name: 'Front Desk PC' })).toHaveAttribute('href', '/devices/d1');
    expect(screen.queryByRole('link', { name: 'alpha-01' })).toBeNull();
    expect(screen.getByText('alpha-01')).toHaveAttribute('title', 'alpha-01');
    expect(screen.getByRole('link', { name: 'beta-02' })).toHaveAttribute('href', '/devices/d2');
  });

  it('sorts by the shown name, not the hostname', async () => {
    // hostname order is alpha-01 < beta-02; shown-name order is "Zulu Desk" > beta-02.
    const mixed = [
      { ...rows[0], deviceDisplayName: 'Zulu Desk' },
      { ...rows[1], deviceDisplayName: null },
    ] as unknown as ScriptExecution[];
    await show(mixed);
    sortBy('Device');
    expect(within(bodyRows()[0]).getByRole('link', { name: 'beta-02' })).toBeInTheDocument();
    expect(within(bodyRows()[1]).getByRole('link', { name: 'Zulu Desk' })).toBeInTheDocument();
  });

  it('search matches the display name and still matches the hostname', async () => {
    await show(named);
    const input = screen.getByPlaceholderText('Search this page…');
    fireEvent.change(input, { target: { value: 'front desk' } });
    expect(bodyRows()).toHaveLength(1);
    fireEvent.change(input, { target: { value: 'alpha-01' } });
    expect(bodyRows()).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Front Desk PC' })).toBeInTheDocument();
  });
});

// A `pending` execution has no `started_at` yet (the API returns NULL until
// the agent picks it up); the STARTED column must not misrender that as an
// epoch date, and DURATION must be computed from real timestamps rather than
// a `duration` field the API never returns.
describe('ExecutionHistory pending/duration rendering', () => {
  it('does not render an epoch date in the STARTED column for a pending execution', async () => {
    const pendingRow = {
      id: 'p1',
      scriptId: 's1',
      scriptName: 'Pending Script',
      deviceId: 'd1',
      deviceHostname: 'gamma-03',
      status: 'pending',
      startedAt: null,
    } as unknown as ScriptExecution;

    await show([pendingRow]);

    const row = bodyRows()[0];
    // Columns: checkbox, device, status, STARTED, duration, exit code, actions.
    const startedCell = row.querySelectorAll('td')[3];
    // Pre-fix, `new Date(null)` is epoch (Jan 1 1970 UTC) and formats as a
    // real-looking date/time ("Dec 31, 05:00 PM") since the STARTED column's
    // format string carries no year to give the bug away numerically — the
    // placeholder is the only reliable signal that it was NOT formatted.
    expect(startedCell).toHaveTextContent('Not reported');
  });

  it('computes the DURATION column from startedAt/completedAt when the API omits `duration`', async () => {
    const completedRow = {
      id: 'c1',
      scriptId: 's1',
      scriptName: 'Timed Script',
      deviceId: 'd1',
      deviceHostname: 'delta-04',
      status: 'completed',
      startedAt: '2026-08-10T10:00:00.000Z',
      completedAt: '2026-08-10T10:01:00.000Z',
      // no `duration` field — exactly what the API returns today
    } as unknown as ScriptExecution;

    await show([completedRow]);

    const row = bodyRows()[0];
    expect(within(row).getByText('1m 0s')).toBeInTheDocument();
  });
});

// #9563 — the row chip on /scripts/:id/executions used to read "Queued —
// device offline" for every queued run; it now follows the device's status.
describe('ExecutionHistory queued label follows the device status (#9563)', () => {
  const queuedRow = (deviceStatus?: string) => [{
    id: 'q1',
    scriptId: 's1',
    scriptName: 'Disk Cleanup',
    deviceId: 'd1',
    deviceHostname: 'alpha-01',
    status: 'queued',
    startedAt: null,
    deviceStatus,
  }] as unknown as ScriptExecution[];

  it('an online device reads awaiting pickup, not offline', async () => {
    await show(queuedRow('online'));
    expect(within(bodyRows()[0]!).getByText('Queued — awaiting pickup')).toBeInTheDocument();
    expect(screen.queryByText(/device offline/i)).toBeNull();
  });

  it('an offline device reads device offline', async () => {
    await show(queuedRow('offline'));
    expect(within(bodyRows()[0]!).getByText('Queued — device offline')).toBeInTheDocument();
  });
});

// #13159 — list rows: a run cancelled before delivery has no duration/exit code;
// one stopped while running keeps both.
describe('ExecutionHistory cancelled rows (#13159)', () => {
  const cancelledRows = [
    {
      id: 'q1', scriptId: 's1', scriptName: 'Clear Temp', deviceId: 'd1', deviceHostname: 'offline-01',
      status: 'cancelled', cancelState: 'confirmed', cancelPrevStatus: 'queued',
      startedAt: '2026-12-04T09:00:00.000Z', completedAt: '2026-12-04T09:00:23.000Z',
    },
    {
      id: 'r1', scriptId: 's2', scriptName: 'Long Job', deviceId: 'd2', deviceHostname: 'online-02',
      status: 'cancelled', cancelState: 'confirmed', cancelPrevStatus: 'running',
      startedAt: '2026-12-04T10:00:00.000Z', completedAt: '2026-12-04T10:02:05.000Z', exitCode: 137,
    },
  ] as unknown as ScriptExecution[];

  it('shows "Did not run" for the queued-cancelled row and real data for the running-cancelled row', async () => {
    await show(cancelledRows);
    const [queued, running] = bodyRows();
    expect(within(queued).getByText('Did not run')).toBeInTheDocument();
    expect(within(queued).queryByText('23s')).not.toBeInTheDocument();
    expect(within(running).getByText('2m 5s')).toBeInTheDocument();
    expect(within(running).getByText('137')).toBeInTheDocument();
    expect(within(running).queryByText('Did not run')).not.toBeInTheDocument();
  });
});

describe('formatDuration', () => {
  afterEach(async () => { await applyLocale('en'); });

  it('writes the units of the reader', async () => {
    expect([0.4, 12, 60, 3720].map(formatDuration)).toEqual(['<1s', '12s', '1m 0s', '1h 2m']);
    await applyLocale('tr-TR');
    expect(formatDuration(3720)).toMatch(/1\s?sa.* 2\s?d/);
  });

  it('never writes 60 seconds', async () => {
    expect(formatDuration(59.7)).toBe('1m 0s');
    expect(formatDuration(119.6)).toBe('2m 0s');
  });
});
