import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

// What a row of Time & billing says about its entry.

let grants: string[] = [];
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (resource: string, action: string) => grants.includes('*:*') || grants.includes(`${resource}:${action}`) }) }));
const fetchWithAuth = vi.fn();
const auth = vi.hoisted(() => ({ tokens: null, user: { id: 'me', isPlatformAdmin: false } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(auth), { getState: () => auth }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TicketTimeBilling from './TicketTimeBilling';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';
import { formatDate } from '../../lib/dateTimeFormat';

const entry = { id: 'te-1', userId: 'me', userName: 'Tech', startedAt: '2026-06-14T09:00:00Z', endedAt: '2026-06-14T09:45:00Z', durationMinutes: 45, description: 'diag', isBillable: true, billingStatus: 'not_billed' };
let rows: object[];
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeEach(() => {
  grants = ['time_entries:read', 'time_entries:write'];
  auth.user.isPlatformAdmin = false;
  rows = [entry];
  resetWorkTypeCache();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/billing-profiles/work-types') return json({ workTypes: [] });
    if (url.includes('/time-entries?')) return json({ data: rows, total: rows.length });
    return json({ data: null });
  });
});
const draw = async () => { render(<TicketTimeBilling ticketId="tk-1" />); await screen.findByTestId('ticket-billing-entries'); };
const invoiced = (id = 'te-1') => screen.queryByTestId(`ticket-billing-entry-invoiced-${id}`);
const link = (id = 'te-1') => screen.queryByTestId(`ticket-billing-entry-link-${id}`);

describe('an invoiced entry', () => {
  it('says so; every other state says nothing', async () => {
    const others = ['not_billed', 'no_charge', 'contract', 'awaiting_approval', undefined];
    rows = [{ ...entry, billingStatus: 'billed' }, ...others.map((billingStatus, i) => ({ ...entry, id: `o-${i}`, billingStatus }))];
    await draw();
    expect(invoiced()).toHaveTextContent('Invoiced');
    for (const i of others.keys()) expect(invoiced(`o-${i}`)).toBeNull();
  });
});

describe('an entry whose request the customer declined', () => {
  it('says so and no longer that it waits', async () => {
    rows = [{ ...entry, billingStatus: 'awaiting_approval', approvalRequestId: 'rq-1' }];
    const before = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string) => (url === '/tickets/tk-1/approval-summary' ? json({ data: { requests: [{ id: 'rq-1', status: 'denied' }] } }) : before(url)));
    await draw();
    await waitFor(() => expect(screen.getByTestId('time-entry-awaiting-approval-te-1')).toHaveTextContent('Not approved'));
  });
});

describe('the day of an entry, and the way to it', () => {
  const day = formatDate('2026-06-14T00:00:00Z', { timeZone: 'UTC', dateStyle: 'medium' });

  it('shows the day the timesheet has it under, as a link to it there', async () => {
    await draw();
    expect(link()).toHaveTextContent(day);
    expect(link()).toHaveAttribute('href', '/timesheet#week=2026-06-08&entry=te-1');
    expect(link()).toHaveAccessibleName(`${day}: open this entry on the timesheet`);
  });

  it('the entry of a colleague: a link for an administrator, the day alone for anyone else', async () => {
    rows = [{ ...entry, userId: 'u-2' }];
    const { unmount } = render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByText(day)).toBeInTheDocument();
    expect(link()).toBeNull();
    unmount();
    grants = ['*:*'];
    await draw();
    expect(link()).toHaveAttribute('href', '/timesheet#week=2026-06-08&tech=u-2&entry=te-1');
  });

  it('a platform administrator gets the link, too', async () => {
    auth.user.isPlatformAdmin = true;
    rows = [{ ...entry, userId: 'u-2' }];
    await draw();
    expect(link()).toBeInTheDocument();
  });

  it('an answer that does not say whose or when has no link, and no invented day', async () => {
    rows = [{ ...entry, userId: undefined }, { ...entry, id: 'te-2', startedAt: undefined }];
    await draw();
    expect(link()).toBeNull();
    expect(link('te-2')).toBeNull();
    expect(screen.getAllByText(day)).toHaveLength(1);
  });
});
