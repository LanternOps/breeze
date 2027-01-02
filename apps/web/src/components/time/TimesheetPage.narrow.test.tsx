import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me' }, tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner', orgId: null, partnerId: 'p-1' }))}.s` } };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TimesheetPage from './TimesheetPage';
import { AwaitingApprovalChip } from './HeldEntryControls';
import { expectReadable, palette, PANE_BASES } from '../../testUtils/themeContrast';

const entry = {
  id: 'te-1', startedAt: '2026-06-08T09:00:00Z', endedAt: '2026-06-08T10:30:00Z', durationMinutes: 90,
  description: 'patching', isBillable: false, hourlyRate: null, currencyCode: null, isApproved: true,
  ticketId: 'tk-1', ticketNumber: 'T-1', ticketSubject: 'Printer', orgId: 'o-1', orgName: 'Example',
  userName: 'Tech', billingStatus: 'not_billed', source: 'remote_session', billingOverridden: true,
};
const week = {
  weekStart: '2026-06-08',
  days: [{ date: '2026-06-08', totalMinutes: 90, billableMinutes: 0, entries: [entry] }],
  totals: { totalMinutes: 90, billableMinutes: 0, billableAmounts: [] },
};
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

beforeEach(() => {
  window.location.hash = '#week=2026-06-08';
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/time-entries/timesheet')) {
      // Another technician's sheet is refused: the page says so and shows one's own.
      return url.includes('userId=') ? json({}, 403) : json({ data: week });
    }
    if (url.startsWith('/users')) return json({ data: [{ id: 'u-1', name: 'Tech', email: 'tech@example.com' }] });
    return json({ data: {} });
  });
});

/** The palette classes (`bg-green-100`) in a class list: they do not follow the theme. */
const paletteClasses = (classes: string) =>
  classes.split(/\s+/).filter((c) => {
    const hue = c.match(/(?:bg|text|border)-([a-z]+-\d{2,3})(?:\/\d+)?$/)?.[1];
    return hue !== undefined && palette.includes(`--color-${hue}:`);
  });

describe('the timesheet in a small window', () => {
  it('keeps ticket, organization and note on a line of their own, without the marks', async () => {
    render(<TimesheetPage />);
    const what = await screen.findByTestId('timesheet-what-te-1');
    expect(what).toContainElement(screen.getByTestId('ticket-record-link'));
    expect(what).toContainElement(screen.getByTestId('org-record-link'));
    expect(what).toHaveTextContent('patching');
    for (const other of ['timesheet-work-type-te-1', 'timesheet-approved-te-1', 'time-entry-source-te-1', 'timesheet-outcome-te-1', 'time-entry-billing-by-hand-te-1']) {
      expect(what).not.toContainElement(screen.getByTestId(other));
    }
  });

  it('marks an entry in colours that are readable in both themes', async () => {
    render(<TimesheetPage />);
    for (const id of ['timesheet-approved-te-1', 'time-entry-source-te-1', 'time-entry-billing-by-hand-te-1']) {
      const classes = (await screen.findByTestId(id)).className;
      expect(paletteClasses(classes), id).toEqual([]);
      expectReadable(id, classes, [], PANE_BASES);
    }
  });

  it('marks an entry that waits for the customer in such colours', () => {
    render(<AwaitingApprovalChip entry={{ id: 'te-2' }} />);
    const { className } = screen.getByTestId('time-entry-awaiting-approval-te-2');
    expect(paletteClasses(className)).toEqual([]);
    expectReadable('awaiting approval', className, [], PANE_BASES);
  });

  it('says in such colours that another sheet was refused', async () => {
    window.location.hash = '#week=2026-06-08&tech=u-1';
    render(<TimesheetPage />);
    const { className } = await screen.findByTestId('timesheet-admin-notice');
    expect(paletteClasses(className)).toEqual([]);
    expectReadable('admin notice', className, [], PANE_BASES);
  });
});
