import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import OrgServiceTab from './OrgServiceTab';
import type { OrgFetch } from './orgRecordFetch';

// With the real table: both parts of the tab show the same list.
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const LIST = '/orgs/org-1/deliverables';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const soon = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
const ROW = { id: 'd-1', orgId: 'org-1', contractId: null, contractName: null, name: 'Monthly report', cadence: 'monthly', status: 'on_track', active: true, portalVisible: false, nextDue: soon, lastDelivered: null };

let answers: Array<() => Response>;
const orgFetch = vi.fn(async (path: string) => {
  if (!path.startsWith(LIST)) return json({ data: [] });
  return (answers.length > 1 ? answers.shift()! : answers[0]!)();
});
const reads = () => orgFetch.mock.calls.filter(([path]) => path.startsWith(LIST)).length;
const show = () => render(<OrgServiceTab orgId="org-1" orgFetch={orgFetch as unknown as OrgFetch} />);

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => undefined));
afterEach(() => { vi.restoreAllMocks(); orgFetch.mockClear(); });

describe('the service tab reads its list once for both parts', () => {
  it('one request fills the table and the upcoming list', async () => {
    answers = [() => json({ data: [ROW] })];
    show();
    await screen.findAllByTestId('deliverable-name-d-1');
    expect(screen.getByTestId('org-service-upcoming')).toHaveTextContent('Monthly report');
    expect(reads()).toBe(1);
  });

  it.each([
    ['500', () => new Response('<!doctype html>', { status: 500 })],
    ['500 with the text of a fault', () => json({ error: 'Internal Server Error' }, 500)],
    ['200 that is not JSON', () => new Response('<!doctype html>', { status: 200 })],
  ])('%s: one Retry repairs both, and no status is shown', async (_name, fault) => {
    answers = [fault, () => json({ data: [ROW] })];
    show();
    await screen.findByTestId('deliverables-state-error');
    expect(screen.getByTestId('org-service-tab')).not.toHaveTextContent(/Request failed|Malformed|Internal Server Error/);
    // The part above says that it is not known what is due, and offers no second button.
    expect(screen.getByTestId('org-service-error')).toHaveTextContent('Could not load deliverables.');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findAllByTestId('deliverable-name-d-1');
    expect(screen.queryByTestId('org-service-error')).toBeNull();
    expect(screen.getByTestId('org-service-upcoming')).toHaveTextContent('Monthly report');
    await waitFor(() => expect(document.body).not.toHaveFocus());
    expect(reads()).toBe(2);
  });
});
