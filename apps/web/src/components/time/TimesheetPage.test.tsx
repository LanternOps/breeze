import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { applyLocale } from '../../lib/i18n';

let canManageBilling = true;
// #8133: time_entries:write gates the Delete action separately from billing.
let canWriteTime = true;
let canReadOrgs = true;
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (r: string, action: string) => (r === '*' ? canApprove : r === 'organizations' ? canReadOrgs : action === 'write' ? canWriteTime : canManageBilling) }),
}));
// The API's rule for approving and for changing approved entries.
let canApprove = true;
beforeEach(() => { canManageBilling = true; canWriteTime = true; canApprove = true; canReadOrgs = true; });
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me', email: 'me@example.com' }, tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner', orgId: null, partnerId: 'p-1' }))}.s` } };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }),
  };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import { confirmLeave } from '../../lib/unsavedWork';
import TimesheetPage from './TimesheetPage';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';

const entry = { id: 'te-1', startedAt: '2026-06-08T09:00:00Z', endedAt: '2026-06-08T10:30:00Z', durationMinutes: 90, description: 'patching', isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR', isApproved: false, ticketId: 'tk-1', ticketNumber: 'T-2026-0042', ticketSubject: 'x', userName: 'Todd', billingStatus: 'not_billed' };
const week = {
  weekStart: '2026-06-08',
  days: [
    { date: '2026-06-08', totalMinutes: 90, billableMinutes: 90, entries: [entry] },
    ...['09', '10', '11', '12', '13', '14'].map((d) => ({ date: `2026-06-${d}`, totalMinutes: 0, billableMinutes: 0, entries: [] }))
  ],
  totals: { totalMinutes: 90, billableMinutes: 90, billableAmounts: [{ currencyCode: 'EUR', amount: '150.00' }, { currencyCode: 'USD', amount: '20.00' }] }
};
const jsonRes = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => ({ data }) }) as Response;

/** The answer to the read of the chosen entries just before they are approved. */
const readAgain = (entries: unknown[]) => ({ ok: true, json: async () => ({ data: entries, total: entries.length }) }) as Response;

beforeEach(() => {
  resetWorkTypeCache();
  window.location.hash = '#week=2026-06-08';
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [{ id: 'wt-2', name: 'On-site', isActive: true }] }) } as Response;
    if (url.startsWith('/time-entries/timesheet')) return jsonRes(week);
    if (url.startsWith('/users')) return jsonRes([{ id: 'u-1', name: 'Todd', email: 't@x' }]);
    return jsonRes({});
  });
});

describe('TimesheetPage', () => {
  it.each([
    ['#week=2026-06-08&tech=u-1', 'Harbour Technician'],
    ['#week=2026-06-08', 'me@example.com'],
  ])('says on paper whose sheet it is and for which days, without the choice of them (%s)', async (hash, name) => {
    window.location.hash = hash;
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/users') ? jsonRes([{ id: 'u-1', name: 'Harbour Technician', email: 't@example.com' }]) : answer(url)));
    render(<TimesheetPage />);
    await screen.findByTestId('timesheet-entry-te-1');
    const sheet = screen.getByTestId('timesheet-on-paper');
    await waitFor(() => expect(sheet).toHaveTextContent(`${name}June 8, 2026 – June 14, 2026`));
    expect(sheet).toHaveClass('hidden', 'print:block');
    expect(sheet.nextElementSibling).toHaveClass('print:hidden');
  });

  it('fetches the week from the hash and renders day totals + entries', async () => {
    render(<TimesheetPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(expect.stringContaining('/time-entries/timesheet?weekStart=2026-06-08')));
    expect((await screen.findByTestId('timesheet-day-2026-06-08')).textContent).toContain('1h 30m');
    expect(screen.getByTestId('timesheet-entry-te-1').textContent).toContain('T-2026-0042');
    expect(screen.getByTestId('timesheet-total').textContent).toContain('1h 30m');
  });

  it('a week in the address that is no date does not take the page down', async () => {
    window.location.hash = '#week=2026-13-45';
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-week')).toBeInTheDocument();
  });

  it('renders AccessDenied (not a load error) when the own-sheet GET is 403', async () => {
    window.location.hash = '#week=2026-06-08';
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) return { ok: false, status: 403, json: async () => ({}) } as Response;
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-error')).not.toBeInTheDocument();
  });

  // W06 (#3900) provenance badge. `manual` is the default for every entry ever
  // typed by hand, so badging it would put a chip on nearly every row and say
  // nothing — only a non-manual source is worth surfacing.
  it('shows a provenance badge for a non-manual entry and none for a manual one', async () => {
    const fromSession = { ...entry, id: 'e1', source: 'remote_session' };
    const manual = { ...entry, id: 'e2', source: 'manual' };
    const noSource = { ...entry, id: 'e3' };  // older server: field absent
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) {
        return jsonRes({ ...week, days: [{ ...week.days[0], entries: [fromSession, manual, noSource] }, ...week.days.slice(1)] });
      }
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    expect((await screen.findByTestId('time-entry-source-e1')).textContent).toBe('From remote session');
    expect(screen.queryByTestId('time-entry-source-e2')).toBeNull();
    expect(screen.queryByTestId('time-entry-source-e3')).toBeNull();
  });

  it('labels every value in the vocabulary', async () => {
    const rows = (['timer', 'location', 'remote_session', 'support_session'] as const)
      .map((source, i) => ({ ...entry, id: `s${i}`, source }));
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) {
        return jsonRes({ ...week, days: [{ ...week.days[0], entries: rows }, ...week.days.slice(1)] });
      }
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    expect((await screen.findByTestId('time-entry-source-s0')).textContent).toBe('Timer');
    expect(screen.getByTestId('time-entry-source-s1').textContent).toBe('From location');
    expect(screen.getByTestId('time-entry-source-s2').textContent).toBe('From remote session');
    expect(screen.getByTestId('time-entry-source-s3').textContent).toBe('From Quick Support');
  });

  it('renders one money chip per currency in the week total, never a summed figure', async () => {
    render(<TimesheetPage />);
    const amounts = await screen.findByTestId('timesheet-billable-amounts');
    expect(amounts.textContent).toContain('€150.00');
    expect(amounts.textContent).toContain('$20.00');
    expect(amounts.textContent).not.toContain('170');
    expect(screen.getByTestId('timesheet-billable-amount-EUR').textContent).toBe('€150.00');
    expect(screen.getByTestId('timesheet-billable-amount-USD').textContent).toBe('$20.00');
  });

  it('omits the money chips when the week carries no billable amounts', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, totals: { totalMinutes: 90, billableMinutes: 90, billableAmounts: [] } });
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    const total = await screen.findByTestId('timesheet-total');
    expect(total.textContent).toContain('1h 30m');
    expect(screen.queryByTestId('timesheet-billable-amounts')).toBeNull();
    expect(total.textContent).not.toContain('$');
  });

  it('renders each entry rate in its stamped currency — no USD fallback', async () => {
    const jpy = { ...entry, id: 'te-2', hourlyRate: '50.00', currencyCode: 'JPY' };
    const unrated = { ...entry, id: 'te-3', hourlyRate: null, currencyCode: null, isBillable: false };
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) {
        return jsonRes({ ...week, days: [{ ...week.days[0], entries: [entry, jpy, unrated] }, ...week.days.slice(1)] });
      }
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-outcome-te-1')).toHaveTextContent('€100.00');
    expect(screen.getByTestId('timesheet-outcome-te-2')).toHaveTextContent('¥50');
    expect(screen.getByTestId('timesheet-entry-te-2').textContent).not.toContain('$');
    expect(screen.getByTestId('timesheet-entry-te-3').textContent).not.toContain('$');
  });

  // #9957: the outcome ("€100.00/h") already states the rate and the labour line
  // repeats it in "h × rate = amount"; a third, bare rate figure right after the
  // amount read like a second amount.
  it('prints the rate once per row — no bare rate figure beside the labour amount', async () => {
    const unrated = { ...entry, id: 'te-3', hourlyRate: null, currencyCode: null, isBillable: false };
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) {
        return jsonRes({ ...week, days: [{ ...week.days[0], entries: [entry, unrated] }, ...week.days.slice(1)] });
      }
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-outcome-te-1')).toHaveTextContent('€100.00');
    expect(screen.queryByTestId('timesheet-rate-te-1')).toBeNull();
    expect(screen.queryByTestId('timesheet-rate-te-3')).toBeNull();
  });

  it('#8604: the edit form tells the tech the note prints on the invoice', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(week);
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId(`timesheet-edit-${entry.id}`));
    expect(screen.getByTestId('time-entry-note-invoice-cue')).toHaveTextContent(/on their invoice/i);
  });

  // Review #5 (#3776): a billed entry may still have its description edited, but
  // the API rejects the PATCH (409 ENTRY_BILLED) if any locked field is PRESENT
  // in the body — so the body must carry only the description for billed rows.
  it('edits a billed entry with a description-only PATCH body and disables the locked inputs', async () => {
    const billed = { ...entry, id: 'te-b', billingStatus: 'billed' };
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ ...week.days[0], entries: [billed] }, ...week.days.slice(1)] });
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-edit-te-b'));
    expect(screen.getByTestId('timesheet-edit-work-type')).toBeDisabled();
    expect((screen.getByTestId('timesheet-edit-billable-te-b') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('timesheet-edit-rate-te-b') as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('timesheet-edit-description-te-b'), { target: { value: 'patching (rebooted twice)' } });
    fireEvent.click(screen.getByTestId('timesheet-edit-save-te-b'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((a) => a[0] === '/time-entries/te-b' && (a[1] as RequestInit)?.method === 'PATCH');
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ description: 'patching (rebooted twice)' });
    });
  });

  it('sends only changed billing overrides for an unbilled entry', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
    expect((screen.getByTestId('timesheet-edit-rate-te-1') as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByTestId('timesheet-edit-rate-te-1')).toHaveProperty('readOnly', false);
    fireEvent.change(screen.getByTestId('timesheet-edit-rate-te-1'), { target: { value: '120' } });
    expect(screen.getByTestId('timesheet-edit-outcome-te-1')).toHaveTextContent('€120.00/h');
    fireEvent.click(screen.getByTestId('timesheet-edit-save-te-1'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((a) => a[0] === '/time-entries/te-1' && (a[1] as RequestInit)?.method === 'PATCH');
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ description: 'patching', hourlyRate: 120 });
    });
  });

  it('week navigation updates the hash and refetches', async () => {
    render(<TimesheetPage />);
    await screen.findByTestId('timesheet-day-2026-06-08');
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(expect.stringContaining('weekStart=2026-06-01')));
    expect(window.location.hash).toContain('week=2026-06-01');
  });

  it('bulk-approves selected entries and surfaces skippedReasons', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-te-1'));
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries?')) return readAgain([entry]);
      if (url === '/time-entries/bulk-approve') return jsonRes({ updated: 0, skipped: 1, skippedReasons: { ENTRY_RUNNING: 1 }, total: 1 });
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(week);
      if (url.startsWith('/users')) return jsonRes([{ id: 'u-1', name: 'Todd', email: 't@x' }]);
      return jsonRes({});
    });
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries/bulk-approve');
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ ids: ['te-1'], approve: true });
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
  });

  // BQ-6: a PATCH 404 means the row was deleted underneath the tech (e.g. by
  // another session). Editing must not leave a ghost row stuck in edit mode —
  // exit edit mode and refetch so the row disappears from the list.
  it('exits edit mode and refetches the sheet when saving a 404d (deleted) entry', async () => {
    // Keyed on the exact requested weekStart, not a raw call count — the
    // component's "seed" mount fires an extra timesheet request for today's
    // Monday before the hash-adopted week=2026-06-08 request lands (#2421),
    // and a call-count-based counter would miscount which response is which.
    let weekCalls = 0;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/time-entries/te-1' && init?.method === 'PATCH') {
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) } as Response;
      }
      if (url.startsWith('/time-entries/timesheet?weekStart=2026-06-08')) {
        weekCalls += 1;
        // Second load of THIS week (post-404 refetch): the entry is gone.
        return jsonRes(weekCalls === 1 ? week : { ...week, days: [{ ...week.days[0], entries: [] }, ...week.days.slice(1)] });
      }
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(week); // discarded seed-mount response
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
    fireEvent.click(screen.getByTestId('timesheet-edit-save-te-1'));
    await waitFor(() => expect(screen.queryByTestId('timesheet-edit-description-te-1')).toBeNull());
    await waitFor(() => expect(weekCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByTestId('timesheet-entry-te-1')).toBeNull());
  });

  it('falls back to own timesheet with a notice when another tech 403s', async () => {
    window.location.hash = '#week=2026-06-08&tech=u-2';
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('userId=u-2')) return { ok: false, status: 403, json: async () => ({ error: 'admin required' }) } as Response;
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(week);
      if (url.startsWith('/users')) return jsonRes([{ id: 'u-2', name: 'Bo', email: 'b@x' }]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-admin-notice')).toBeTruthy();
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(expect.not.stringContaining('userId=u-2')));
  });
});

it('names the work type on each entry, and never alone above the days', async () => {
  const base = fetchWithAuth.getMockImplementation()!;
  fetchWithAuth.mockImplementation(async (url: string, init?: unknown) => (url.startsWith('/time-entries/timesheet')
    ? jsonRes({ ...week, days: [{ ...week.days[0], entries: [{ ...entry, workTypeId: 'wt-2', workType: { id: 'wt-2', name: 'On-site', isActive: true } }, { ...entry, id: 'te-2' }] }] })
    : base(url, init)));
  render(<TimesheetPage />);
  expect(await screen.findByTestId('timesheet-work-type-te-1')).toHaveTextContent(/^Work type: On-site$/);
  expect(screen.getByTestId('timesheet-work-type-te-2')).toHaveTextContent(/^No work type$/);
  expect(screen.queryByText(/^Work type$/i)).toBeNull();
});

it('MOUNT: timesheet PATCHes the selected workTypeId', async () => {
  render(<TimesheetPage />);
  fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
  const picker = screen.getByTestId('timesheet-edit-work-type');
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: 'wt-2' } });
  fireEvent.click(screen.getByTestId('timesheet-edit-save-te-1'));
  await waitFor(() => {
    const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries/te-1' && args[1]?.method === 'PATCH');
    expect(call).toBeTruthy();
    expect(JSON.parse(call![1].body).workTypeId).toBe('wt-2');
  });
});

// A closed picker cuts a name it has no room for, and cannot wrap it. jsdom has no layout: 160 px cut "Remote support, after hours".
it('gives the picker of the work type the room of its longest name', async () => {
  render(<TimesheetPage />);
  fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
  const room = screen.getByTestId('timesheet-edit-work-type').parentElement!;
  expect(room).toHaveClass('w-full', 'sm:w-auto', 'sm:max-w-full');
  expect(room).not.toHaveClass('sm:w-40');
});

it('MOUNT: displays an archived row label and can explicitly clear it', async () => {
  const priorRoute = fetchWithAuth.getMockImplementation()!;
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ ...week.days[0], entries: [{ ...entry, workTypeId: 'wt-old', workType: { id: 'wt-old', name: 'Legacy', isActive: false } }] }] });
    return priorRoute(url);
  });
  render(<TimesheetPage />);
  expect(await screen.findByTestId('timesheet-work-type-te-1')).toHaveTextContent('Legacy');
  fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
  const picker = screen.getByTestId('timesheet-edit-work-type');
  await waitFor(() => expect(picker).toBeEnabled());
  expect(picker).toHaveValue('wt-old');
  expect(picker).toHaveTextContent('Legacy (archived)');
  fireEvent.change(picker, { target: { value: '' } });
  fireEvent.click(screen.getByTestId('timesheet-edit-save-te-1'));
  await waitFor(() => {
    const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries/te-1' && args[1]?.method === 'PATCH');
    expect(call).toBeTruthy();
    expect(JSON.parse(call![1].body).workTypeId).toBeNull();
  });
});


it('shows the billing outcome and prevents unauthorized billing overrides', async () => {
  canManageBilling = false;
  render(<TimesheetPage />);
  expect(await screen.findByTestId('timesheet-outcome-te-1')).toHaveTextContent('€100.00');
  fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
  expect(screen.getByTestId('timesheet-edit-rate-te-1')).toHaveProperty('readOnly', true);
  expect(screen.getByTestId('timesheet-edit-billable-te-1')).toBeDisabled();
  fireEvent.click(screen.getByTestId('timesheet-edit-save-te-1'));
  await waitFor(() => expect(fetchWithAuth.mock.calls.some(([url, init]) => url === '/time-entries/te-1' && init?.method === 'PATCH')).toBe(true));
  const body = JSON.parse(fetchWithAuth.mock.calls.find(([url, init]) => url === '/time-entries/te-1' && init?.method === 'PATCH')![1].body);
  expect(body).not.toHaveProperty('hourlyRate');
  expect(body).not.toHaveProperty('isBillable');
});


it('preserves an overridden outcome when the work type changes', async () => {
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ ...week.days[0], entries: [{ ...entry, billingOverridden: true }] }, ...week.days.slice(1)] });
    if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [{ id: 'wt-2', name: 'On-site', isActive: true }] }) } as Response;
    return jsonRes([]);
  });
  render(<TimesheetPage />);
  fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
  await waitFor(() => expect(screen.getByTestId('timesheet-edit-work-type').querySelector('option[value="wt-2"]')).not.toBeNull());
  fireEvent.change(screen.getByTestId('timesheet-edit-work-type'), { target: { value: 'wt-2' } });
  expect(screen.getByTestId('timesheet-edit-outcome-te-1')).toHaveTextContent('€100.00/h');
  expect(screen.getByTestId('timesheet-edit-outcome-te-1')).not.toHaveTextContent('recalculated');
});

describe('worked vs billed hours on the timesheet (#4628 W03)', () => {
  const withEntry = (over: Record<string, unknown>, dayOver: Record<string, unknown> = {}) => ({
    ...week,
    days: [
      { date: '2026-06-08', totalMinutes: 30, billableMinutes: 30, ...dayOver, entries: [{ ...entry, ...over }] },
      ...['09', '10', '11', '12', '13', '14'].map((d) => ({ date: `2026-06-${d}`, totalMinutes: 0, billableMinutes: 0, entries: [] })),
    ],
    totals: { totalMinutes: 30, billableMinutes: 30, billableAmounts: [{ currencyCode: 'USD', amount: '225.00' }] },
  });
  const serve = (sheet: unknown) => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [] }) } as Response;
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(sheet);
      if (url.startsWith('/users')) return jsonRes([{ id: 'u-1', name: 'Todd', email: 't@x' }]);
      return jsonRes({});
    });
  };

  it('shows billed vs worked on an entry row', async () => {
    serve(withEntry({ durationMinutes: 30, billableMinutes: 60 }));
    render(<TimesheetPage />);
    expect(await screen.findByText('0.50 h worked · 1.00 h billed')).toBeInTheDocument();
  });

  it('day totals still report ACTUAL minutes, not the billed quantity (§3.5)', async () => {
    // The day must carry a DIFFERENT billed figure, or the negative below is
    // unfalsifiable: with both at 30 nothing in the payload could render as
    // "1h 0m", and the assertion would pass however the component read it.
    serve(withEntry({ durationMinutes: 30, billableMinutes: 60 }, { billableMinutes: 60 }));
    render(<TimesheetPage />);
    expect((await screen.findByTestId('timesheet-day-2026-06-08')).textContent).toContain('30m');
    expect(screen.getByTestId('timesheet-day-2026-06-08').textContent).not.toContain('1h 0m');
  });

  it('adds no line when the billed quantity equals the worked time', async () => {
    serve(withEntry({ durationMinutes: 60, billableMinutes: 60 }));
    render(<TimesheetPage />);
    await screen.findByTestId('timesheet-entry-te-1');
    expect(screen.queryByText(/h worked ·/)).toBeNull();
  });
});

// #8133: delete an entry from the timesheet row.
describe('TimesheetPage — delete entry (#8133)', () => {
  beforeEach(() => { showToast.mockReset(); });
  const sheetWith = (rows: unknown[]) => ({ ...week, days: [{ ...week.days[0], entries: rows }, ...week.days.slice(1)] });
  const routeWith = (rows: unknown[], onDelete: (url: string) => Response) => {
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return onDelete(url);
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(sheetWith(rows));
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
  };

  it('deletes an unbilled entry only after the confirm dialog, then reloads the week', async () => {
    routeWith([entry], () => jsonRes({ deleted: true }));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-1'));
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/time-entries/te-1', expect.anything());
    expect((await screen.findByTestId('timesheet-delete-dialog')).textContent).toContain('T-2026-0042');
    const loads = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/time-entries/timesheet'));
    const loadsBefore = loads().length;
    fireEvent.click(screen.getByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Entry deleted' })));
    await waitFor(() => expect(loads().length).toBe(loadsBefore + 1));
    await new Promise((r) => setTimeout(r, 50));
    expect(loads().length).toBe(loadsBefore + 1);
  });

  it('reloads once (via the timer event) after deleting the running timer', async () => {
    routeWith([{ ...entry, id: 'run-1', endedAt: null }], () => jsonRes({ deleted: true }));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-run-1'));
    const loads = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/time-entries/timesheet'));
    const loadsBefore = loads().length;
    fireEvent.click(await screen.findByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(loads().length).toBe(loadsBefore + 1));
    await new Promise((r) => setTimeout(r, 50));
    expect(loads().length).toBe(loadsBefore + 1);
  });

  it('does not reload the old week when a delete settles after the user moved on', async () => {
    let resolveDelete: (r: Response) => void = () => {};
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Promise<Response>((r) => { resolveDelete = r; });
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(sheetWith([entry]));
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-1'));
    fireEvent.click(await screen.findByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' })));
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(expect.stringContaining('weekStart=2026-06-01')));
    const loads = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/time-entries/timesheet'));
    const settledBefore = loads().length;
    resolveDelete(jsonRes({ deleted: true }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await new Promise((r) => setTimeout(r, 50));
    expect(loads().length).toBe(settledBefore);
    expect(String(loads().at(-1)?.[0])).toContain('weekStart=2026-06-01');
  });

  it('a delete that settles after a week switch leaves the new week\'s confirm open and usable', async () => {
    let resolveDelete: (r: Response) => void = () => {};
    const older = { ...entry, id: 'te-old', startedAt: '2026-06-01T09:00:00Z', endedAt: '2026-06-01T10:30:00Z' };
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Promise<Response>((r) => { resolveDelete = r; });
      if (url.startsWith('/time-entries/timesheet')) {
        return jsonRes(url.includes('weekStart=2026-06-01')
          ? { ...sheetWith([older]), weekStart: '2026-06-01', days: [{ ...week.days[0], date: '2026-06-01', entries: [older] }, ...week.days.slice(1)] }
          : sheetWith([entry]));
      }
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-1'));
    fireEvent.click(await screen.findByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' })));
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-old'));
    expect(await screen.findByTestId('timesheet-delete-dialog')).toBeInTheDocument();
    expect((screen.getByTestId('timesheet-delete-confirm') as HTMLButtonElement).disabled).toBe(false);
    resolveDelete(jsonRes({ deleted: true }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('timesheet-delete-dialog')).toBeInTheDocument();
    expect((screen.getByTestId('timesheet-delete-confirm') as HTMLButtonElement).disabled).toBe(false);
  });

  it('localizes the not-found refusal', async () => {
    routeWith([entry], () => ({ ok: false, status: 404, json: async () => ({ error: 'Time entry not found', code: 'ENTRY_NOT_FOUND' }) }) as Response);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-1'));
    fireEvent.click(await screen.findByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'This entry no longer exists.' })));
  });

  it('names no ticket for a standalone entry', async () => {
    routeWith([{ ...entry, id: 'solo-1', ticketId: null, ticketNumber: null }], () => jsonRes({ deleted: true }));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-solo-1'));
    const text = (await screen.findByTestId('timesheet-delete-dialog')).textContent ?? '';
    expect(text).toContain('This permanently removes the 1h 30m entry. It can\'t be undone.');
    expect(text).not.toContain('null');
    // No dead link for an entry without a ticket.
    const row = screen.getByTestId('timesheet-entry-solo-1');
    expect(row.querySelector('a[href="/tickets/null"]')).toBeNull();
  });

  it('closes an open confirm when the week changes, deleting nothing', async () => {
    routeWith([entry], () => jsonRes({ deleted: true }));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-1'));
    expect(await screen.findByTestId('timesheet-delete-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    await waitFor(() => expect(screen.queryByTestId('timesheet-delete-dialog')).toBeNull());
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' }));
  });

  it('uses delete wording when the server says the entry is not the caller\'s', async () => {
    routeWith([entry], () => ({ ok: false, status: 403, json: async () => ({ error: 'You can only manage your own time entries', code: 'NOT_OWN_ENTRY' }) }) as Response);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-1'));
    fireEvent.click(await screen.findByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: 'You can only delete your own time entries.',
    })));
  });

  it('offers no Delete on an invoiced entry', async () => {
    routeWith([{ ...entry, id: 'billed-1', billingStatus: 'billed' }, { ...entry, id: 'open-1' }], () => jsonRes({}));
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-delete-open-1')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-delete-billed-1')).toBeNull();
  });

  it('offers no Delete without time-entry write permission', async () => {
    canWriteTime = false;
    routeWith([entry], () => jsonRes({}));
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-edit-te-1')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-delete-te-1')).toBeNull();
  });

  it('shows the friendly refusal when the server says the entry is invoiced', async () => {
    routeWith([entry], () => ({ ok: false, status: 409, json: async () => ({ error: 'This entry has been invoiced and cannot be deleted; void the invoice first', code: 'ENTRY_BILLED' }) }) as Response);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-delete-te-1'));
    fireEvent.click(await screen.findByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: "This entry has been invoiced and can't be deleted. Void the invoice first.",
    })));
  });
});

// Customer work approval (#8196).
describe('TimesheetPage held time', () => {
  const heldEntry = { ...entry, id: 'held-1', billingStatus: 'awaiting_approval' };
  const route = () => fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [] }) } as Response;
    if (url.startsWith('/time-entries/timesheet')) {
      return jsonRes({ ...week, days: [{ date: '2026-06-08', totalMinutes: 90, billableMinutes: 90, entries: [heldEntry, entry] }, ...week.days.slice(1)] });
    }
    if (url.startsWith('/users')) return jsonRes([]);
    return jsonRes({});
  });

  it('chips held entries and offers Write off only to billing managers', async () => {
    route();
    const { unmount } = render(<TimesheetPage />);
    expect(await screen.findByTestId('time-entry-awaiting-approval-held-1')).toBeInTheDocument();
    expect(screen.queryByTestId('time-entry-awaiting-approval-te-1')).toBeNull();
    expect(screen.getByTestId('time-entry-write-off-held-1')).toBeInTheDocument();
    expect(screen.queryByTestId('time-entry-write-off-te-1')).toBeNull();
    unmount();
    canManageBilling = false;
    render(<TimesheetPage />);
    await screen.findByTestId('time-entry-awaiting-approval-held-1');
    expect(screen.queryByTestId('time-entry-write-off-held-1')).toBeNull();
  });

  it('offers no Write off while the customer has not answered', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [] }) } as Response;
      if (url === '/tickets/tk-1/approval-summary') return jsonRes({ requests: [{ id: 'rq-1', status: 'pending' }] });
      if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ date: '2026-06-08', totalMinutes: 90, billableMinutes: 90, entries: [{ ...heldEntry, ticketId: 'tk-1', approvalRequestId: 'rq-1' }] }, ...week.days.slice(1)] });
      return jsonRes([]);
    });
    render(<TimesheetPage />);
    await screen.findByTestId('time-entry-awaiting-approval-held-1');
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([url]) => url === '/tickets/tk-1/approval-summary')).toBe(true));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('time-entry-write-off-held-1')).toBeNull();
  });

  it('says that the customer did not approve, from the one read that Write off needs', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [] }) } as Response;
      if (url === '/tickets/tk-1/approval-summary') return jsonRes({ requests: [{ id: 'rq-1', status: 'denied' }] });
      if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ date: '2026-06-08', totalMinutes: 90, billableMinutes: 90, entries: [{ ...heldEntry, ticketId: 'tk-1', approvalRequestId: 'rq-1' }] }, ...week.days.slice(1)] });
      return jsonRes([]);
    });
    render(<TimesheetPage />);
    await waitFor(() => expect(screen.getByTestId('time-entry-awaiting-approval-held-1')).toHaveTextContent('Not approved'));
    expect(screen.getByTestId('time-entry-write-off-held-1')).toBeInTheDocument();
    expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/tickets/tk-1/approval-summary')).toHaveLength(1);
  });

  it('marks an entry whose billing was set by hand, and no other', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ ...week.days[0], entries: [{ ...entry, billingOverridden: true }, { ...entry, id: 'te-plain', billingOverridden: false }, { ...entry, id: 'te-old' }] }, ...week.days.slice(1)] });
      return jsonRes([]);
    });
    render(<TimesheetPage />);
    expect(await screen.findByTestId(`time-entry-billing-by-hand-${entry.id}`)).toHaveTextContent('Billing set by hand');
    expect(screen.queryByTestId('time-entry-billing-by-hand-te-plain')).toBeNull();
    expect(screen.queryByTestId('time-entry-billing-by-hand-te-old')).toBeNull();
  });

  it('shows localized copy when the write-off is refused with ENTRY_NOT_RESOLVABLE', async () => {
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { ok: false, status: 409, json: async () => ({ error: 'x', code: 'ENTRY_NOT_RESOLVABLE' }) } as Response;
      if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [] }) } as Response;
      if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ date: '2026-06-08', totalMinutes: 90, billableMinutes: 90, entries: [heldEntry] }, ...week.days.slice(1)] });
      return jsonRes([]);
    });
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('time-entry-write-off-held-1'));
    fireEvent.click(await screen.findByTestId('time-entry-write-off-confirm-held-1'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringMatching(/written off once its approval request/),
    })));
  });

});

// #9561: every labour figure on the timesheet is explainable — the entry's
// rounded hours × rate = amount, with the rule beside the week total.
describe('labour rule visibility (#9561)', () => {
  const withEntries = (rows: unknown[]) => fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/time-entries/timesheet')) return jsonRes({ ...week, days: [{ ...week.days[0], entries: rows }, ...week.days.slice(1)] });
    if (url.startsWith('/users')) return jsonRes([]);
    return jsonRes({});
  });

  it.each([
    [1, '0.02', '$2.70'], [20, '0.33', '$44.55'], [25, '0.42', '$56.70'],
    [30, '0.50', '$67.50'], [59, '0.98', '$132.30'], [61, '1.02', '$137.70'],
  ])('%i min at $135.00 → %s h × $135.00 = %s', async (minutes, hours, amount) => {
    withEntries([{ ...entry, id: 'lab', durationMinutes: minutes, hourlyRate: '135.00', currencyCode: 'USD' }]);
    render(<TimesheetPage />);
    expect((await screen.findByTestId('timesheet-labor-lab')).textContent).toBe(`${hours} h × $135.00 = ${amount}`);
  });

  it('prices the billed quantity in the stamped currency', async () => {
    withEntries([{ ...entry, id: 'eur', durationMinutes: 5, billableMinutes: 30 }]);
    render(<TimesheetPage />);
    expect((await screen.findByTestId('timesheet-labor-eur')).textContent).toBe('0.50 h × €100.00 = €50.00');
  });

  it('shows no breakdown for a non-billable, unrated or running entry', async () => {
    withEntries([
      { ...entry, id: 'nb', isBillable: false },
      { ...entry, id: 'nr', hourlyRate: null, currencyCode: null },
      { ...entry, id: 'run', endedAt: null },
    ]);
    render(<TimesheetPage />);
    await screen.findByTestId('timesheet-entry-nb');
    expect(screen.queryByTestId('timesheet-labor-nb')).toBeNull();
    expect(screen.queryByTestId('timesheet-labor-nr')).toBeNull();
    expect(screen.queryByTestId('timesheet-labor-run')).toBeNull();
  });

  // jsdom lays nothing out: the width itself was measured in a browser.
  it('a long name does not push Log time to a second line: the choice has a greatest width, the open list the full name', async () => {
    const name = 'Maximiliane Alexandra Musterfrau-Beispielhausen (External)';
    const mocked = fetchWithAuth.getMockImplementation() as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url.startsWith('/users')
      ? ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'u-9', name, email: 'm@example.com' }] }) } as Response)
      : mocked(url, init)));
    render(<TimesheetPage />);
    const choice = await screen.findByTestId('timesheet-tech-select');
    expect(choice).toHaveClass('max-w-48');
    expect(within(choice).getByRole('option', { name })).toBeInTheDocument();
  });

  it('states the rule beside the week total when it carries money', async () => {
    render(<TimesheetPage />);
    expect((await screen.findByTestId('timesheet-labor-rule')).textContent).toMatch(/rounded to hours \(2 decimals\) × its rate/);
  });
});

// #14909: a failed read must never leave another week's or technician's sheet
// under the current heading.
describe('TimesheetPage failed reads', () => {
  type Answer = () => Response | Promise<Response>;
  const failed = (status = 500) => ({ ok: false, status, json: async () => ({ error: 'x' }) }) as Response;
  const sheetFor = (weekStart: string, rows: unknown[]) => ({
    ...week, weekStart, days: [{ ...week.days[0], date: weekStart, entries: rows }, ...week.days.slice(1)],
  });
  const other = { ...entry, id: 'te-other' };
  let answers: Record<string, Answer>;
  let onMutation: Answer;
  // Keys are "<week>" for the own sheet and "<week>:<tech>" for a technician's.
  const install = () => {
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/time-entries/timesheet')) {
        const q = new URLSearchParams(url.split('?')[1]);
        const key = [q.get('weekStart'), q.get('userId')].filter(Boolean).join(':');
        return (answers[key] ?? (() => jsonRes(sheetFor(q.get('weekStart')!, []))))();
      }
      if (init?.method) return onMutation();
      if (url.startsWith('/time-entries?')) return readAgain([entry, other]);
      if (url.startsWith('/users')) return jsonRes([{ id: 'u-1', name: 'Tech One', email: 'a@x' }, { id: 'u-2', name: 'Tech Two', email: 'b@x' }]);
      return jsonRes({});
    });
  };
  const deferred = () => {
    let resolve: (r: Response) => void = () => {};
    const promise = new Promise<Response>((r) => { resolve = r; });
    return { promise, resolve: async (r: Response) => { await act(async () => { resolve(r); await promise; }); } };
  };
  const bulkCalls = () => fetchWithAuth.mock.calls.filter(([u]) => u === '/time-entries/bulk-approve');
  const refresh = () => act(async () => { window.dispatchEvent(new CustomEvent('breeze:timer-changed')); });
  /** Whatever approve control is still offered gets pressed: none of it may reach the old entries. */
  const pressApprove = () => {
    for (const id of ['timesheet-approve-selected', 'timesheet-unapprove-selected']) {
      const button = screen.queryByTestId(id);
      if (button) fireEvent.click(button);
    }
  };
  const openAndTick = async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-te-1'));
    expect(screen.getByTestId('timesheet-bulk-bar')).toBeInTheDocument();
    await screen.findByTestId('timesheet-tech-select');
  };
  const expectOldSheetGone = () => {
    expect(screen.queryByTestId('timesheet-entry-te-1')).toBeNull();
    expect(screen.queryByTestId('timesheet-total')).toBeNull();
    expect(screen.queryByTestId('timesheet-bulk-bar')).toBeNull();
  };

  beforeEach(() => {
    showToast.mockReset();
    answers = { '2026-06-08': () => jsonRes(sheetFor('2026-06-08', [entry])) };
    onMutation = () => jsonRes({ updated: 1, skipped: 0, skippedReasons: {}, total: 1 });
    install();
  });

  it.each([
    ['a 500', () => failed()],
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('week change with %s: the old entries cannot be approved, and the error offers Retry', async (_name, answer) => {
    answers['2026-06-01'] = answer as Answer;
    await openAndTick();
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(expect.stringContaining('weekStart=2026-06-01')));
    await act(async () => {});
    pressApprove();
    await act(async () => {});
    expect(bulkCalls()).toEqual([]);
    expectOldSheetGone();
    expect(await screen.findByTestId('timesheet-error')).toHaveTextContent('The timesheet could not be loaded.');

    answers['2026-06-01'] = () => jsonRes(sheetFor('2026-06-01', [other]));
    fireEvent.click(screen.getByTestId('timesheet-retry'));
    expect(await screen.findByTestId('timesheet-entry-te-other')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-error')).toBeNull();
  });

  it('technician change with a failing read: same, nothing of the earlier technician is left', async () => {
    answers['2026-06-08:u-2'] = () => failed();
    await openAndTick();
    fireEvent.change(screen.getByTestId('timesheet-tech-select'), { target: { value: 'u-2' } });
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(expect.stringContaining('userId=u-2')));
    await act(async () => {});
    pressApprove();
    await act(async () => {});
    expect(bulkCalls()).toEqual([]);
    expectOldSheetGone();
    expect(await screen.findByTestId('timesheet-error')).toBeInTheDocument();
  });

  it('shows the loading state, not the old sheet, as soon as the week changes', async () => {
    answers['2026-06-01'] = () => new Promise<Response>(() => {});
    await openAndTick();
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    expectOldSheetGone();
    expect(screen.getByTestId('timesheet-loading')).toBeInTheDocument();
  });

  it('a late answer for an earlier week changes nothing', async () => {
    const late = deferred();
    answers['2026-06-01'] = () => late.promise;
    await openAndTick();
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    fireEvent.click(screen.getByTestId('timesheet-next-week'));
    fireEvent.click(await screen.findByTestId('timesheet-select-te-1'));
    await late.resolve(jsonRes(sheetFor('2026-06-01', [other])));
    expect(screen.queryByTestId('timesheet-entry-te-other')).toBeNull();
    expect(screen.getByTestId('timesheet-entry-te-1')).toBeInTheDocument();
    expect(screen.getByTestId('timesheet-bulk-bar')).toBeInTheDocument();
  });

  it('a late answer for an earlier technician changes nothing', async () => {
    const late = deferred();
    answers['2026-06-08:u-2'] = () => late.promise;
    await openAndTick();
    fireEvent.change(screen.getByTestId('timesheet-tech-select'), { target: { value: 'u-2' } });
    fireEvent.change(screen.getByTestId('timesheet-tech-select'), { target: { value: '' } });
    await screen.findByTestId('timesheet-entry-te-1');
    await late.resolve(jsonRes(sheetFor('2026-06-08', [other])));
    expect(screen.queryByTestId('timesheet-entry-te-other')).toBeNull();
    expect(screen.getByTestId('timesheet-entry-te-1')).toBeInTheDocument();
  });

  it('an older read of the same week that fails after a newer one succeeded changes nothing', async () => {
    const late = deferred();
    await openAndTick();
    answers['2026-06-08'] = () => late.promise;
    await refresh();
    answers['2026-06-08'] = () => jsonRes(sheetFor('2026-06-08', [other]));
    await refresh();
    await screen.findByTestId('timesheet-entry-te-other');
    await late.resolve(failed());
    expect(screen.queryByTestId('timesheet-refresh-error')).toBeNull();
    expect(screen.getByTestId('timesheet-entry-te-other')).toBeInTheDocument();
  });

  it('an approval that settles after a week change neither unticks nor replaces the new week', async () => {
    const late = deferred();
    onMutation = () => late.promise;
    answers['2026-06-01'] = () => jsonRes(sheetFor('2026-06-01', [other]));
    await openAndTick();
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    fireEvent.click(await screen.findByTestId('timesheet-select-te-other'));
    await late.resolve(jsonRes({ updated: 1, skipped: 0, skippedReasons: {}, total: 1 }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await act(async () => {});
    expect(screen.queryByTestId('timesheet-entry-te-1')).toBeNull();
    expect(screen.getByTestId('timesheet-select-te-other')).toBeChecked();
  });

  it('an edit that settles after a week change leaves the edit open in the new week alone', async () => {
    const late = deferred();
    onMutation = () => late.promise;
    answers['2026-06-01'] = () => jsonRes(sheetFor('2026-06-01', [other]));
    await openAndTick();
    fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
    fireEvent.click(screen.getByTestId('timesheet-edit-save-te-1'));
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    fireEvent.click(await screen.findByTestId('timesheet-edit-te-other'));
    await late.resolve(jsonRes({}));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await act(async () => {});
    expect(screen.getByTestId('timesheet-edit-description-te-other')).toBeInTheDocument();
  });

  it('an open edit does not come back after leaving the week and returning', async () => {
    await openAndTick();
    fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
    fireEvent.click(screen.getByTestId('timesheet-prev-week'));
    fireEvent.click(screen.getByTestId('timesheet-next-week'));
    expect(await screen.findByTestId('timesheet-entry-te-1')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-edit-description-te-1')).toBeNull();
  });

  it('a failed refresh of the same view keeps entries and ticks and says so; Retry clears it', async () => {
    await openAndTick();
    answers['2026-06-08'] = () => failed();
    await refresh();
    expect(await screen.findByTestId('timesheet-refresh-error')).toHaveTextContent('could not be refreshed');
    expect(screen.getByTestId('timesheet-entry-te-1')).toBeInTheDocument();
    expect(screen.getByTestId('timesheet-bulk-bar')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-error')).toBeNull();

    answers['2026-06-08'] = () => jsonRes(sheetFor('2026-06-08', [entry, other]));
    fireEvent.click(screen.getByTestId('timesheet-retry'));
    expect(await screen.findByTestId('timesheet-entry-te-other')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-refresh-error')).toBeNull();
  });

  it('a refresh that is refused (403) removes the sheet and shows the refusal', async () => {
    await openAndTick();
    answers['2026-06-08'] = () => failed(403);
    await refresh();
    expect(await screen.findByTestId('timesheet-denied')).toBeInTheDocument();
    expectOldSheetGone();
  });

  it.each([
    ['no sheet', () => jsonRes(null)],
    ['a sheet for another week', () => jsonRes(sheetFor('2026-05-25', [other]))],
  ])('an answer that carries %s is a failed read, not a blank page', async (_name, answer) => {
    answers['2026-06-08'] = answer;
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-error')).toBeInTheDocument();
  });
});

describe('Log time from the timesheet (F2)', () => {
  const P = 'timesheet-log';
  // The entry stands in the week of 8 June 2026; the page starts on another one.
  const logged = { id: 'te-new', startedAt: '2026-06-10T10:00:00.000Z' };
  let answer: () => Promise<Response>;
  const sheetFor = (weekStart: string) => {
    const days = Array.from({ length: 7 }, (_, i) => ({
      date: new Date(Date.parse(`${weekStart}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10),
      totalMinutes: 0, billableMinutes: 0, entries: [],
    }));
    return { weekStart, days, totals: { totalMinutes: 0, billableMinutes: 0, billableAmounts: [] } };
  };
  const sheetReads = () => fetchWithAuth.mock.calls.map(([u]) => u as string).filter((u) => u.startsWith('/time-entries/timesheet'));
  const posts = () => fetchWithAuth.mock.calls.filter(([u, i]) => u === '/time-entries' && i?.method === 'POST');

  beforeEach(() => {
    showToast.mockReset();
    answer = async () => jsonRes(logged, 201);
    window.location.hash = '#week=2026-06-22';
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/time-entries' && init?.method === 'POST') return answer();
      if (url.startsWith('/time-entries/timesheet')) return jsonRes(sheetFor(new URLSearchParams(url.split('?')[1]).get('weekStart')!));
      if (url.startsWith('/users')) return jsonRes([{ id: 'u-1', name: 'Todd', email: 't@x' }, { id: 'u-me', name: 'Me', email: 'm@x' }]);
      if (url.startsWith('/tickets?')) return jsonRes([{ id: 'tk-7', internalNumber: 'T-2026-0007', subject: 'Printer down', orgName: 'Contoso' }]);
      return jsonRes({});
    });
  });

  const fillAndSave = async () => {
    fireEvent.click(await screen.findByTestId('timesheet-log-time'));
    fireEvent.change(screen.getByTestId(`${P}-ticket-search`), { target: { value: 'printer' } });
    fireEvent.click(await screen.findByTestId(`${P}-ticket-result-tk-7`));
    fireEvent.change(screen.getByTestId(`${P}-minutes`), { target: { value: '30' } });
    fireEvent.click(screen.getByTestId(`${P}-submit`));
  };

  it('saves for the chosen ticket and shows the week and the day of the entry', async () => {
    render(<TimesheetPage />);
    await fillAndSave();
    expect(await screen.findByTestId('timesheet-day-2026-06-10')).toHaveAttribute('data-just-logged', 'true');
    // The day gets the focus a moment after it is drawn.
    await waitFor(() => expect(screen.getByTestId('timesheet-day-2026-06-10')).toHaveFocus());
    expect(window.location.hash).toBe('#week=2026-06-08');
    expect(screen.queryByTestId(P)).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0]![1].body)).toMatchObject({ ticketId: 'tk-7' });
    fireEvent.click(screen.getByTestId('timesheet-next-week'));
    fireEvent.click(await screen.findByTestId('timesheet-prev-week'));
    expect(await screen.findByTestId('timesheet-day-2026-06-10')).not.toHaveAttribute('data-just-logged');
  });

  it('reads the week again when the entry stands in the week on screen', async () => {
    window.location.hash = '#week=2026-06-08';
    render(<TimesheetPage />);
    await screen.findByTestId('timesheet-day-2026-06-10');
    const before = sheetReads().length;
    await fillAndSave();
    await waitFor(() => expect(sheetReads()).toHaveLength(before + 1));
    await waitFor(() => expect(screen.getByTestId('timesheet-day-2026-06-10')).toHaveAttribute('data-just-logged', 'true'));
  });

  it('an answer after the person left the page does not write to the address of the next one', async () => {
    let release!: () => void;
    answer = () => new Promise((r) => { release = () => r(jsonRes(logged, 201)); });
    const { unmount } = render(<TimesheetPage />);
    await fillAndSave();
    await waitFor(() => expect(posts()).toHaveLength(1));
    unmount();
    window.location.hash = '#T-1';
    await act(async () => { release(); });
    expect(window.location.hash).toBe('#T-1');
  });

  it('no answer: keeps the form and reads the week where the entry would stand', async () => {
    answer = async () => { throw new TypeError('Failed to fetch'); };
    render(<TimesheetPage />);
    await fillAndSave();
    expect(await screen.findByTestId(`${P}-not-known`)).toHaveTextContent('not known whether this was saved');
    const start = JSON.parse(posts()[0]![1].body).startedAt.slice(0, 10) as string;
    expect(await screen.findByTestId(`timesheet-day-${start}`)).toBeInTheDocument();
    // It may not exist: the day is shown, not marked as logged.
    expect(screen.getByTestId(`timesheet-day-${start}`)).not.toHaveAttribute('data-just-logged');
    expect(screen.getByTestId(`${P}-minutes`)).toHaveValue(30);
    expect(posts()).toHaveLength(1);
  });

  it('an answer that comes while another technician is on screen moves nothing', async () => {
    let settle!: (r: Response) => void;
    answer = () => new Promise((resolve) => { settle = resolve; });
    render(<TimesheetPage />);
    await fillAndSave();
    fireEvent.change(await screen.findByTestId('timesheet-tech-select'), { target: { value: 'u-1' } });
    // Not saved yet, as far as the page knows.
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(sheetReads().at(-1)).toContain('userId=u-1'));
    const before = sheetReads().length;
    await act(async () => { settle(jsonRes(logged, 201)); });
    expect(window.location.hash).toBe('#week=2026-06-22&tech=u-1');
    expect(sheetReads()).toHaveLength(before);
  });

  it('is offered on the person\'s own timesheet only', async () => {
    window.location.hash = '#week=2026-06-08&tech=u-1';
    const { unmount } = render(<TimesheetPage />);
    await screen.findByTestId('timesheet-day-2026-06-10');
    expect(screen.queryByTestId('timesheet-log-time')).toBeNull();
    unmount();
    // A link may name the person themselves.
    window.location.hash = '#week=2026-06-08&tech=u-me';
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-log-time')).toBeInTheDocument();
  });

  describe('with something typed', () => {
    const question = () => screen.queryByTestId('settings-discard-dialog');
    const open = async () => {
      render(<TimesheetPage />);
      fireEvent.click(await screen.findByTestId('timesheet-log-time'));
      await screen.findByRole('option', { name: 'Todd' });
    };
    const type = (part: string, value: string) => fireEvent.change(screen.getByTestId(`${P}-${part}`), { target: { value } });
    const keep = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(question()).toBeNull());
      expect(screen.getByTestId(`${P}-description`)).toHaveValue('patched the server');
    };
    const WAYS: [string, () => void, () => void][] = [
      ['the Log time button', () => fireEvent.click(screen.getByTestId('timesheet-log-time')), () => expect(window.location.hash).toBe('#week=2026-06-22')],
      ['another technician', () => fireEvent.change(screen.getByTestId('timesheet-tech-select'), { target: { value: 'u-1' } }), () => expect(window.location.hash).toBe('#week=2026-06-22&tech=u-1')],
      ['the previous week', () => fireEvent.click(screen.getByTestId('timesheet-prev-week')), () => expect(window.location.hash).toBe('#week=2026-06-15')],
      ['the next week', () => fireEvent.click(screen.getByTestId('timesheet-next-week')), () => expect(window.location.hash).toBe('#week=2026-06-29')],
      ['this week', () => fireEvent.click(screen.getByTestId('timesheet-this-week')), () => expect(window.location.hash).not.toBe('#week=2026-06-22')],
    ];

    it.each(WAYS)('%s asks first: Cancel keeps the text, Discard goes on without it', async (_way, leave, gone) => {
      await open();
      type('description', 'patched the server');
      leave();
      expect(question()).toBeInTheDocument();
      expect(window.location.hash).toBe('#week=2026-06-22');
      await keep();
      leave();
      fireEvent.click(screen.getByTestId('settings-discard-confirm'));
      await waitFor(() => expect(screen.queryByTestId(P)).toBeNull());
      gone();
    });

    it.each(WAYS)('%s asks nothing while only what the page filled in is there', async (_way, leave, gone) => {
      await open();
      leave();
      expect(question()).toBeNull();
      gone();
    });

    it('another week in the address asks, and Discard drops the text', async () => {
      await open();
      type('description', 'patched the server');
      const go = () => act(async () => {
        const oldURL = window.location.href;
        window.history.pushState(null, '', '#week=2026-06-01');
        window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
      });
      await go();
      expect(question()).toBeInTheDocument();
      await keep();
      await go();
      fireEvent.click(screen.getByTestId('settings-discard-confirm'));
      expect(await screen.findByTestId('timesheet-day-2026-06-01')).toBeInTheDocument();
      expect(screen.queryByTestId(P)).toBeNull();
    });

    it('This week asks nothing and keeps the text when it is on screen already', async () => {
      window.location.hash = '';
      await open();
      type('description', 'patched the server');
      fireEvent.click(screen.getByTestId('timesheet-this-week'));
      expect(question()).toBeNull();
      expect(screen.getByTestId(`${P}-description`)).toHaveValue('patched the server');
    });

    it('leaving the page asks', async () => {
      await open();
      expect(confirmLeave()).toBe(true);
      type('description', 'patched the server');
      const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
      expect(confirmLeave()).toBe(false);
      expect(ask).toHaveBeenCalledTimes(1);
      ask.mockRestore();
    });

    it('a saved entry leaves nothing to ask about', async () => {
      render(<TimesheetPage />);
      await fillAndSave();
      await screen.findByTestId('timesheet-day-2026-06-10');
      fireEvent.click(screen.getByTestId('timesheet-prev-week'));
      expect(question()).toBeNull();
      expect(window.location.hash).toBe('#week=2026-06-01');
    });

    it.each([
      ['saved', async () => jsonRes({ id: 'te-new', startedAt: '2026-05-20T10:00:00.000Z' }, 201)],
      ['not known to be saved', async () => { throw new TypeError('Failed to fetch'); }],
    ])('an entry of another week that is %s leaves the one being changed open', async (_how, post) => {
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/time-entries' && init?.method === 'POST') return post();
        if (url.startsWith('/time-entries/timesheet')) return jsonRes(new URLSearchParams(url.split('?')[1]).get('weekStart') === week.weekStart ? week : sheetFor('2026-05-18'));
        if (url.startsWith('/tickets?')) return jsonRes([{ id: 'tk-7', internalNumber: 'T-2026-0007', subject: 'Printer down', orgName: 'Contoso' }]);
        return jsonRes({});
      });
      window.location.hash = '#week=2026-06-08';
      render(<TimesheetPage />);
      fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
      fireEvent.change(screen.getByTestId('timesheet-edit-description-te-1'), { target: { value: 'other words' } });
      await fillAndSave();
      await waitFor(() => expect(showToast.mock.calls.length > 0 || screen.queryByTestId(`${P}-not-known`) !== null).toBe(true));
      await act(async () => {});
      expect(screen.getByTestId('timesheet-edit-description-te-1')).toHaveValue('other words');
      expect(window.location.hash).toBe('#week=2026-06-08');
    });

    it('a changed entry asks before another week, and not when the empty Log time panel is closed', async () => {
      fetchWithAuth.mockImplementation(async (url: string) => {
        if (url.startsWith('/time-entries/timesheet')) return jsonRes(new URLSearchParams(url.split('?')[1]).get('weekStart') === week.weekStart ? week : sheetFor('2026-06-15'));
        if (url.startsWith('/users')) return jsonRes([{ id: 'u-1', name: 'Todd', email: 't@x' }]);
        return jsonRes({});
      });
      window.location.hash = '#week=2026-06-08';
      await open();
      fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
      fireEvent.change(screen.getByTestId('timesheet-edit-description-te-1'), { target: { value: 'other words' } });
      fireEvent.click(screen.getByTestId('timesheet-log-time'));
      expect(question()).toBeNull();
      expect(screen.queryByTestId(P)).toBeNull();
      fireEvent.click(screen.getByTestId('timesheet-next-week'));
      expect(question()).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('settings-discard-confirm'));
      await waitFor(() => expect(window.location.hash).toBe('#week=2026-06-15'));
    });
  });

  it('is not offered without the right to write time', async () => {
    canWriteTime = false;
    render(<TimesheetPage />);
    await screen.findByTestId('timesheet-day-2026-06-22');
    expect(screen.queryByTestId('timesheet-log-time')).toBeNull();
  });
});

describe('the timesheet for an approver', () => {
  const full = {
    a: { ...entry, id: 'a', orgId: 'org-1', orgName: 'Contoso', ticketSubject: 'Printer down' },
    running: { ...entry, id: 'run', endedAt: null, durationMinutes: 0 },
    done: { ...entry, id: 'done', isApproved: true },
    standalone: { ...entry, id: 'solo', ticketId: null, ticketNumber: null, ticketSubject: null, orgId: null, orgName: null, description: 'admin work' },
    next: { ...entry, id: 'next', startedAt: '2026-06-09T09:00:00Z' },
  };
  let bulkAnswer: () => Promise<Response>;
  beforeEach(() => {
    showToast.mockReset();
    bulkAnswer = async () => jsonRes({ updated: 1, skipped: 0, skippedReasons: {}, total: 1 });
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/time-entries?')) return readAgain(Object.values(full));
      if (url === '/time-entries/bulk-approve') return bulkAnswer();
      if (url.startsWith('/time-entries/timesheet')) {
        return jsonRes({ ...week, days: [
          { ...week.days[0], entries: [full.a, full.running, full.done, full.standalone] },
          { ...week.days[1], entries: [full.next] },
          ...week.days.slice(2),
        ] });
      }
      if (url.startsWith('/users')) return jsonRes([]);
      return jsonRes({});
    });
  });
  const ticked = () => ['a', 'run', 'done', 'solo', 'next'].filter((id) => (screen.getByTestId(`timesheet-select-${id}`) as HTMLInputElement).checked);

  it('names the ticket (number and subject, a link) and its organization (F3)', async () => {
    render(<TimesheetPage />);
    const row = await screen.findByTestId('timesheet-entry-a');
    const ticket = within(row).getByTestId('ticket-record-link');
    expect(ticket).toHaveTextContent('T-2026-0042 Printer down');
    expect(ticket).toHaveAttribute('href', '/tickets/tk-1');
    expect(within(row).getByTestId('org-record-link')).toHaveTextContent('Contoso');
    const solo = screen.getByTestId('timesheet-entry-solo');
    expect(within(solo).queryByTestId('ticket-record-link')).toBeNull();
    expect(within(solo).queryByTestId('org-record-link')).toBeNull();
  });

  it('names the organization as text for a person who may not read organizations (#14905)', async () => {
    canReadOrgs = false;
    render(<TimesheetPage />);
    const row = await screen.findByTestId('timesheet-entry-a');
    expect(within(row).getByText('Contoso')).toBeInTheDocument();
    expect(within(row).queryByTestId('org-record-link')).toBeNull();
    expect(within(row).getByTestId('ticket-record-link')).toHaveAttribute('href', '/tickets/tk-1');
  });

  it('Select all of a day and of the week take only what can be approved (F5)', async () => {
    render(<TimesheetPage />);
    const day = await screen.findByTestId('timesheet-select-day-2026-06-08') as HTMLInputElement;
    fireEvent.click(day);
    expect(ticked()).toEqual(['a', 'solo']);
    expect(day.checked).toBe(true);
    const all = screen.getByTestId('timesheet-select-week') as HTMLInputElement;
    expect(all.checked).toBe(false);
    expect(all.indeterminate).toBe(true);
    fireEvent.click(all);
    expect(ticked()).toEqual(['a', 'solo', 'next']);
    fireEvent.click(day);
    expect(ticked()).toEqual(['next']);
    fireEvent.click(all);
    fireEvent.click(all);
    expect(ticked()).toEqual([]);
    // A day without anything to approve offers no box.
    expect(screen.queryByTestId('timesheet-select-day-2026-06-10')).toBeNull();
    fireEvent.click(all);
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === '/time-entries/bulk-approve')).toBe(true));
    expect(JSON.parse(fetchWithAuth.mock.calls.find(([u]) => u === '/time-entries/bulk-approve')![1].body)).toEqual({ ids: ['a', 'solo', 'next'], approve: true });
  });

  const approvedIds = async () => {
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === '/time-entries/bulk-approve')).toBe(true));
    return JSON.parse(fetchWithAuth.mock.calls.find(([u]) => u === '/time-entries/bulk-approve')![1].body).ids as string[];
  };

  it('approves the one that is ticked, not one whose tick was taken away again', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-a'));
    fireEvent.click(screen.getByTestId('timesheet-select-solo'));
    fireEvent.click(screen.getByTestId('timesheet-select-a'));
    expect(screen.getByTestId('timesheet-bulk-bar')).toHaveTextContent('1 selected');
    expect(await approvedIds()).toEqual(['solo']);
  });

  it('Shift ticks the range over the days, without a running or an approved entry', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-a'));
    fireEvent.click(screen.getByTestId('timesheet-select-next'), { shiftKey: true });
    expect(ticked()).toEqual(['a', 'solo', 'next']);
    expect(screen.getByTestId('timesheet-bulk-bar')).toHaveTextContent('3 selected');
    expect(await approvedIds()).toEqual(['a', 'solo', 'next']);
  });

  it('an approved entry is ticked by its own box only', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-a'));
    fireEvent.click(screen.getByTestId('timesheet-select-done'), { shiftKey: true });
    expect(ticked()).toEqual(['a', 'done']);
  });

  it('each button names the entries it is for, and sends exactly those', async () => {
    const sent = () => fetchWithAuth.mock.calls.filter(([u]) => u === '/time-entries/bulk-approve').map(([, o]) => JSON.parse(o.body));
    render(<TimesheetPage />);
    for (const id of ['a', 'solo', 'done']) fireEvent.click(await screen.findByTestId(`timesheet-select-${id}`));
    expect(screen.getByTestId('timesheet-approve-selected')).toHaveTextContent('Approve selected (2)');
    expect(screen.getByTestId('timesheet-unapprove-selected')).toHaveTextContent('Unapprove (1)');
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => expect(sent()).toEqual([{ ids: ['a', 'solo'], approve: true }]));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('left out') }));
    // The approved one was not part of it and is still ticked.
    await waitFor(() => expect(ticked()).toEqual(['done']));
    expect(screen.queryByTestId('timesheet-approve-selected')).toBeNull();
    await waitFor(() => { fireEvent.click(screen.getByTestId('timesheet-unapprove-selected')); expect(sent()).toHaveLength(2); });
    expect(sent()[1]).toEqual({ ids: ['done'], approve: false });
  });

  it('leaves out of an approval what changed since the week was read, and names it', async () => {
    const impl = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url.startsWith('/time-entries?')
      ? readAgain([{ ...full.a, description: 'something else' }, full.next]) : impl(url, init)));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-a'));
    fireEvent.click(screen.getByTestId('timesheet-select-next'));
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === '/time-entries/bulk-approve')).toBe(true));
    expect(JSON.parse(fetchWithAuth.mock.calls.find(([u]) => u === '/time-entries/bulk-approve')![1].body)).toEqual({ ids: ['next'], approve: true });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: '1 entry was left out, because it was changed, approved or deleted meanwhile: T-2026-0042, patching, 1h 30m',
    }));
  });

  it('opening a ticked entry for editing takes its tick away', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-a'));
    fireEvent.click(screen.getByTestId('timesheet-select-next'));
    fireEvent.click(screen.getByTestId('timesheet-edit-a'));
    expect(screen.getByTestId('timesheet-bulk-bar')).toHaveTextContent('1 selected');
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === '/time-entries/bulk-approve')).toBe(true));
    expect(JSON.parse(fetchWithAuth.mock.calls.find(([u]) => u === '/time-entries/bulk-approve')![1].body).ids).toEqual(['next']);
  });

  it('sends 200 entries, and nothing for 201', async () => {
    const impl = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url.startsWith('/time-entries/timesheet')
      ? jsonRes({ ...week, days: [{ ...week.days[0], entries: Array.from({ length: 201 }, (_, i) => ({ ...full.a, id: `e${i}` })) }, ...week.days.slice(1)] })
      : url.startsWith('/time-entries?') ? readAgain(Array.from({ length: 201 }, (_, i) => ({ ...full.a, id: `e${i}` }))) : impl(url, init)));
    const sentIds = () => fetchWithAuth.mock.calls.filter(([u]) => u === '/time-entries/bulk-approve').map(([, o]) => JSON.parse(o.body).ids.length);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-week'));
    expect(screen.getByTestId('timesheet-approve-selected')).toBeDisabled();
    expect(screen.getByTestId('timesheet-approve-selected').title).toContain('200');
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    expect(sentIds()).toEqual([]);
    fireEvent.click(screen.getByTestId('timesheet-select-e0'));
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => expect(sentIds()).toEqual([200]));
  });

  it('a person who cannot approve gets no ticks, and Edit only where Save works (F5, F6)', async () => {
    canApprove = false;
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-edit-a')).toBeInTheDocument();
    expect(screen.getByTestId('timesheet-edit-a')).toBeEnabled();
    expect(screen.getByTestId('timesheet-edit-done')).toBeDisabled();
    expect(screen.getByTestId('timesheet-edit-done')).toHaveAttribute('title', 'Approved entries can only be changed by an admin.');
    expect(screen.queryByTestId('timesheet-select-week')).toBeNull();
    expect(screen.queryByTestId('timesheet-select-day-2026-06-08')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByTestId('timesheet-bulk-bar')).toBeNull();
  });

  it('an approver may edit an approved entry (F6)', async () => {
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-edit-done')).toBeEnabled();
  });

  it('explains skipped entries in words, and a grey box says why (F7)', async () => {
    bulkAnswer = async () => jsonRes({ updated: 1, skipped: 4, skippedReasons: { ENTRY_RUNNING: 2, ENTRY_NOT_FOUND: 1, SOMETHING_NEW: 1 }, total: 5 });
    render(<TimesheetPage />);
    const grey = await screen.findByTestId('timesheet-select-run');
    expect(grey).toBeDisabled();
    expect(grey).toHaveAttribute('title', 'This timer is still running. Stop it to approve the entry.');
    fireEvent.click(screen.getByTestId('timesheet-select-a'));
    fireEvent.click(screen.getByTestId('timesheet-approve-selected'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: '1 updated, 4 skipped (2 are still running, 1 no longer exists, 1 could not be changed)',
    }));
  });

  it('a ticked entry that is deleted is no longer counted, and a delete that worked reports no error', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-a'));
    fireEvent.click(screen.getByTestId('timesheet-delete-a'));
    fireEvent.click(await screen.findByTestId('timesheet-delete-confirm'));
    await waitFor(() => expect(screen.queryByTestId('timesheet-delete-dialog')).toBeNull());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    await waitFor(() => expect(screen.queryByTestId('timesheet-bulk-bar')).toBeNull());
  });

  it('two quick presses send one approval; no answer is not a failure and the week is read again', async () => {
    bulkAnswer = async () => { throw new TypeError('Failed to fetch'); };
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-a'));
    const reads = () => fetchWithAuth.mock.calls.filter(([u]) => (u as string).startsWith('/time-entries/timesheet')).length;
    const before = reads();
    act(() => { const b = screen.getByTestId('timesheet-approve-selected'); b.click(); b.click(); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') })));
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(fetchWithAuth.mock.calls.filter(([u]) => u === '/time-entries/bulk-approve')).toHaveLength(1);
  });

  it('labels name the entry, never its id (F8)', async () => {
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-select-a')).toHaveAccessibleName('Select T-2026-0042, patching, 1h 30m');
    expect(screen.getByTestId('timesheet-edit-solo')).toHaveAccessibleName('Edit entry admin work, 1h 30m');
    expect(screen.getByTestId('timesheet-delete-a')).toHaveAccessibleName('Delete entry T-2026-0042, patching, 1h 30m');
    expect(screen.getByTestId('timesheet-select-run')).toHaveAccessibleName('Select T-2026-0042, patching, running');
  });

  it('writes dates in the language chosen in Breeze (F8)', async () => {
    await act(async () => { await applyLocale('de-DE'); });
    try {
      render(<TimesheetPage />);
      expect(await screen.findByTestId('timesheet-week-label')).toHaveTextContent('8. Juni 2026');
      expect(await screen.findByTestId('timesheet-day-2026-06-10')).toHaveTextContent('Mi., 10. Juni');
    } finally {
      await act(async () => { await applyLocale('en'); });
    }
  });

  it('Save is off while an edit is being saved', async () => {
    let answer!: () => void;
    const impl = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (init?.method === 'PATCH'
      ? new Promise<Response>((r) => { answer = () => r(jsonRes({ id: 'a' })); })
      : impl(url, init)));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-edit-a'));
    fireEvent.click(screen.getByTestId('timesheet-edit-save-a'));
    fireEvent.click(screen.getByTestId('timesheet-edit-next'));
    expect(screen.getByTestId('timesheet-edit-save-next')).toBeDisabled();
    await act(async () => { answer(); });
    await waitFor(() => expect(screen.getByTestId('timesheet-edit-save-next')).toBeEnabled());
  });
});

describe('TimesheetPage — the technicians cannot be read (F10)', () => {
  function usersAnswer(answer: () => Response) {
    const base = fetchWithAuth.getMockImplementation()!;
    let down = true;
    fetchWithAuth.mockImplementation(async (url: string) => (down && url === '/users' ? answer() : base(url)));
    return { up: () => { down = false; fetchWithAuth.mockClear(); } };
  }

  it.each([
    ['a 500', () => jsonRes({}, 500)],
    ['no answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('says so where the choice would be, and Retry brings the choice (%s)', async (_name, answer) => {
    const server = usersAnswer(answer);
    render(<TimesheetPage />);
    expect(await screen.findByText(/The technicians could not be loaded/)).toBeInTheDocument();
    expect(await screen.findByTestId('timesheet-day-2026-06-08')).toBeInTheDocument();
    server.up();
    fireEvent.click(screen.getByTestId('timesheet-technicians-retry'));
    expect(await screen.findByTestId('timesheet-tech-select')).toBeInTheDocument();
    expect(screen.queryByText(/The technicians could not be loaded/)).toBeNull();
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual(['/users']);
  });

  it('a role that may not list the users sees no choice and no message', async () => {
    usersAnswer(() => jsonRes({}, 403));
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-day-2026-06-08')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-tech-select')).toBeNull();
    expect(screen.queryByTestId('timesheet-technicians-failed')).toBeNull();
  });
});

describe('TimesheetPage: the keyboard focus', () => {
  it.each(['save', 'cancel'])('goes back to Edit of the entry after %s', async (button) => {
    const user = userEvent.setup();
    render(<TimesheetPage />);
    (await screen.findByTestId('timesheet-edit-te-1')).focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByTestId('timesheet-edit-description-te-1'));
    await user.keyboard(' twice');
    screen.getByTestId(`timesheet-edit-${button}-te-1`).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('timesheet-edit-description-te-1')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('timesheet-edit-te-1')).toHaveFocus());
  });
});
