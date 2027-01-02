import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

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

describe('an invoiced entry', () => {
  it('says so; every other state says nothing', async () => {
    const others = ['not_billed', 'no_charge', 'contract', 'awaiting_approval', undefined];
    rows = [{ ...entry, billingStatus: 'billed' }, ...others.map((billingStatus, i) => ({ ...entry, id: `o-${i}`, billingStatus }))];
    await draw();
    expect(invoiced()).toHaveTextContent('Invoiced');
    for (const i of others.keys()) expect(invoiced(`o-${i}`)).toBeNull();
  });
});
