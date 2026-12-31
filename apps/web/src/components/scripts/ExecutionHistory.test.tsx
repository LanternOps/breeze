import { render, screen, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import ExecutionHistory, { formatDuration, type ScriptExecution } from './ExecutionHistory';
import { applyLocale } from '@/lib/i18n';

// Search, period and sorting live in the address.
beforeEach(() => { window.location.hash = ''; });

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// The runs fit on one page, unless a test says otherwise.
const onePage = {
  page: 1, pageSize: 50, total: 1, status: 'all',
  onPageChange: vi.fn(), onPageSizeChange: vi.fn(), onStatusChange: vi.fn(),
} as const;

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

// Query the DOM directly rather than by role: the buttons inside each row
// (Cancel, View details) are the only interactive controls now (#7179 —
// the row itself used to double as role="button", which nested-interactive
// controls inside another interactive element, an axe violation).
function bodyRows(): HTMLElement[] {
  const body = screen.getByRole('table').querySelector('tbody')!;
  return Array.from(body.querySelectorAll('tr'));
}

describe('ExecutionHistory filter selects accessible name (#7156)', () => {
  it('gives the status and date-range filter selects a real accessible name', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);

    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Date range' })).toBeInTheDocument();
  });
});

describe('ExecutionHistory', () => {
  it('shows the device of each run as a link to the device record', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);
    expect(screen.getByRole('link', { name: 'alpha-01' })).toHaveAttribute('href', '/devices/d1');
  });

  it('filters on a search term without throwing when scriptName or deviceHostname is missing', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);

    const search = screen.getByPlaceholderText('Search this page…');
    // Unguarded `.toLowerCase()` on the undefined scriptName of row e2 throws a
    // TypeError out of the filter useMemo, killing the whole render.
    fireEvent.change(search, { target: { value: 'alpha' } });

    expect(screen.getByText('Disk Cleanup')).toBeInTheDocument();
    expect(screen.getByText('alpha-01')).toBeInTheDocument();
    expect(screen.queryByText('beta-02')).toBeNull();
    expect(screen.queryByText('Patch Report')).toBeNull();
    expect(bodyRows()).toHaveLength(1);
  });

  it('matches on the device hostname of a row whose script name is missing', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);

    fireEvent.change(screen.getByPlaceholderText('Search this page…'), { target: { value: 'beta' } });

    expect(screen.getByText('beta-02')).toBeInTheDocument();
    expect(bodyRows()).toHaveLength(1);
    expect(screen.queryByText('Disk Cleanup')).toBeNull();
  });

  it('finds nothing (rather than throwing) for a term no row matches', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);

    fireEvent.change(screen.getByPlaceholderText('Search this page…'), { target: { value: 'zzz-nomatch' } });

    expect(screen.getByText(/No executions found/i)).toBeInTheDocument();
  });

  it('sorts by script name with missing script names present', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);

    // localeCompare on an undefined scriptName throws out of the sort useMemo.
    fireEvent.click(screen.getByText('Script'));

    expect(bodyRows()).toHaveLength(3);
    expect(screen.getByText('Disk Cleanup')).toBeInTheDocument();
    expect(screen.getByText('Patch Report')).toBeInTheDocument();
    // The blank-named row sorts first ascending and is still rendered.
    expect(within(bodyRows()[0]).getByText('beta-02')).toBeInTheDocument();

    // Reversing the direction must also survive the null rows.
    fireEvent.click(screen.getByText('Script'));
    expect(bodyRows()).toHaveLength(3);
  });

  it('sorts by device with a null device hostname present', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);

    fireEvent.click(screen.getByText('Device'));

    expect(bodyRows()).toHaveLength(3);
    expect(screen.getByText('alpha-01')).toBeInTheDocument();
    expect(screen.getByText('beta-02')).toBeInTheDocument();
    // The null-hostname row sorts first ascending; its script name still shows.
    expect(within(bodyRows()[0]).getByText('Patch Report')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Device'));
    expect(bodyRows()).toHaveLength(3);
  });

  it('sorts by script and then by device in one session without throwing', () => {
    render(<ExecutionHistory {...onePage} executions={rows} />);

    fireEvent.click(screen.getByText('Script'));
    fireEvent.click(screen.getByText('Device'));

    expect(bodyRows()).toHaveLength(3);
    expect(screen.getByText('Disk Cleanup')).toBeInTheDocument();
  });

  it('reports the view-details row to the caller when the eye action is clicked', () => {
    const onViewDetails = vi.fn();
    render(<ExecutionHistory {...onePage} executions={rows} onViewDetails={onViewDetails} />);

    fireEvent.click(screen.getAllByTitle('View details')[0]);

    expect(onViewDetails).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1' }));
  });

  // axe (nested-interactive): the row carried role="button" + tabIndex while
  // containing real <button> controls (Cancel, View details) — a screen
  // reader has no way to represent an interactive element nested inside
  // another interactive element. The buttons are the only controls now.
  it('does not expose the row itself as an interactive control', () => {
    render(<ExecutionHistory {...onePage} executions={rows} onViewDetails={vi.fn()} />);

    for (const row of bodyRows()) {
      expect(row).not.toHaveAttribute('role', 'button');
      expect(row).not.toHaveAttribute('tabindex');
    }
  });
});

describe('ExecutionHistory device display name (#14316)', () => {
  const named = [
    { ...rows[0], deviceDisplayName: 'Front Desk PC' },
    { ...rows[1], deviceDisplayName: null },
  ] as unknown as ScriptExecution[];

  it('shows the display name when set and the hostname when not', () => {
    render(<ExecutionHistory {...onePage} executions={named} />);
    expect(screen.getByRole('link', { name: 'Front Desk PC' })).toHaveAttribute('href', '/devices/d1');
    expect(screen.queryByRole('link', { name: 'alpha-01' })).toBeNull();
    expect(screen.getByText('alpha-01')).toHaveAttribute('title', 'alpha-01');
    expect(screen.getByRole('link', { name: 'beta-02' })).toHaveAttribute('href', '/devices/d2');
  });

  it('sorts by the shown name, not the hostname', () => {
    // hostname order is alpha-01 < beta-02; shown-name order is "Zulu Desk" > beta-02.
    const mixed = [
      { ...rows[0], deviceDisplayName: 'Zulu Desk' },
      { ...rows[1], deviceDisplayName: null },
    ] as unknown as ScriptExecution[];
    render(<ExecutionHistory {...onePage} executions={mixed} />);
    fireEvent.click(screen.getByText('Device'));
    expect(within(bodyRows()[0]).getByRole('link', { name: 'beta-02' })).toBeInTheDocument();
    expect(within(bodyRows()[1]).getByRole('link', { name: 'Zulu Desk' })).toBeInTheDocument();
  });

  it('search matches the display name and still matches the hostname', () => {
    render(<ExecutionHistory {...onePage} executions={named} />);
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
  it('does not render an epoch date in the STARTED column for a pending execution', () => {
    const pendingRow = {
      id: 'p1',
      scriptId: 's1',
      scriptName: 'Pending Script',
      deviceId: 'd1',
      deviceHostname: 'gamma-03',
      status: 'pending',
      startedAt: null,
    } as unknown as ScriptExecution;

    render(<ExecutionHistory {...onePage} executions={[pendingRow]} />);

    const row = bodyRows()[0];
    // Columns: script, device, status, STARTED, duration, exit code, actions.
    const startedCell = row.querySelectorAll('td')[3];
    // Pre-fix, `new Date(null)` is epoch (Jan 1 1970 UTC) and formats as a
    // real-looking date/time ("Dec 31, 05:00 PM") since the STARTED column's
    // format string carries no year to give the bug away numerically — the
    // placeholder is the only reliable signal that it was NOT formatted.
    expect(startedCell).toHaveTextContent('—');
  });

  it('computes the DURATION column from startedAt/completedAt when the API omits `duration`', () => {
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

    render(<ExecutionHistory {...onePage} executions={[completedRow]} />);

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

  it('an online device reads awaiting pickup, not offline', () => {
    render(<ExecutionHistory {...onePage} executions={queuedRow('online')} />);
    expect(within(bodyRows()[0]!).getByText('Queued — awaiting pickup')).toBeInTheDocument();
    expect(screen.queryByText(/device offline/i)).toBeNull();
  });

  it('an offline device reads device offline', () => {
    render(<ExecutionHistory {...onePage} executions={queuedRow('offline')} />);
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

  it('shows "Did not run" for the queued-cancelled row and real data for the running-cancelled row', () => {
    render(<ExecutionHistory {...onePage} executions={cancelledRows} />);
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

  it('never writes 60 seconds', () => {
    expect(formatDuration(59.7)).toBe('1m 0s');
    expect(formatDuration(119.6)).toBe('2m 0s');
  });
});
