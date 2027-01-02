/**
 * Questions that are read in several requests: each request has the limit of 30 seconds,
 * so a list of several pages that come slowly is an answer, and one page without any is not.
 */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../stores/auth', async (original) => ({ ...(await original<typeof import('../stores/auth')>()), fetchWithAuth }));
vi.mock('@/lib/fullPartnerAccess', () => ({ useFullPartnerAccess: () => true }));

import { TargetSummary } from '../components/flows/editor/TargetSummary';
import OrgUsersTab from '../components/organizations/record/OrgUsersTab';
import MoveUserToOrgDialog from '../components/settings/MoveUserToOrgDialog';
import { AddToPolicyDialog } from '../components/software/titles/AddToPolicyDialog';
import { useAuthStore } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';

const ORG = { id: 'org-1', name: 'Northwind' };
const PAT = { id: 'u-pat', name: 'Pat Example', email: 'pat@example.com', status: 'active' as const };
const row = (i: number) => ({ id: `r${i}`, name: `Row ${String(i).padStart(3, '0')}`, orgId: ORG.id, mode: 'audit', status: 'active', createdBy: PAT.id, principalType: 'human', keyPrefix: 'brz_a', orgName: ORG.name });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** The list under test, which comes page by page, and how long each of its requests takes. */
let slow: { path: string; takes: number[] };
const serve = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input, 'http://x');
  if (url.pathname !== slow.path) return json({ data: url.pathname === '/roles' ? [{ id: 'role-1', name: 'Viewer', scope: 'organization' }] : [] });
  const limit = Number(url.searchParams.get('limit'));
  const from = Number(url.searchParams.get('offset') ?? (Number(url.searchParams.get('page')) - 1) * limit);
  const total = 2 * limit + 1;
  const ms = slow.takes.shift() ?? Infinity;
  return new Promise((resolve, reject) => {
    if (ms !== Infinity) setTimeout(() => resolve(json({ data: Array.from({ length: Math.min(limit, total - from) }, (_, i) => row(from + i)), pagination: { total } })), ms);
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  });
};

const chooseSites = (form: string) => fireEvent.change(screen.getByTestId(`${form}-site-access`), { target: { value: 'selected' } });
/** The picker draws the first matches only, so the last row is searched for. */
const findSite = (form: string) => {
  fireEvent.change(screen.getByTestId(`${form}-site-search`), { target: { value: 'Row 200' } });
  return screen.queryByText('Row 200') !== null;
};
const move = (org?: typeof ORG) => <MoveUserToOrgDialog user={PAT} org={org} onClose={() => {}} onMoved={() => {}} onListStale={() => {}} />;
/** `last`: the newest row of the last page is there. `failed`: the page says that the list could not be read. */
const readers: Array<[string, string, { open: () => void | Promise<void>; last: () => boolean; failed: () => boolean }]> = [
  ['the policies of AddToPolicyDialog', '/software-policies', {
    open: () => { render(<AddToPolicyDialog orgId={ORG.id} onChoose={() => {}} onClose={() => {}} />); },
    last: () => screen.queryByText('Row 400') !== null,
    failed: () => screen.queryByTestId('add-to-policy-error') !== null,
  }],
  ['the organizations of MoveUserToOrgDialog', '/orgs/organizations', {
    open: () => { render(move()); },
    last: () => screen.queryByRole('option', { name: 'Row 200' }) !== null,
    failed: () => screen.queryByTestId('move-user-orgs-error') !== null,
  }],
  ['the sites of MoveUserToOrgDialog', '/orgs/sites', {
    open: async () => { render(move(ORG)); await pass(0); chooseSites('move-user'); },
    last: () => findSite('move-user'),
    failed: () => screen.queryByTestId('move-user-site-error') !== null,
  }],
  ['the API keys of MoveUserToOrgDialog', '/api-keys', {
    open: () => { render(move(ORG)); },
    last: () => screen.queryByText(/Row 200/) !== null,
    failed: () => screen.queryByTestId('move-user-keys-error') !== null,
  }],
  ['the sites of the invite in OrgUsersTab', '/orgs/sites', {
    open: async () => {
      render(<OrgUsersTab orgId={ORG.id} orgName={ORG.name} orgFetch={fetchWithAuth as never} keepFocus={() => {}} />);
      await pass(0);
      fireEvent.click(screen.getAllByRole('button', { name: /invite/i })[0]!);
      await pass(0);
      chooseSites('invite');
    },
    last: () => findSite('invite'),
    failed: () => screen.queryByTestId('invite-site-error') !== null,
  }],
  ['the sites of a flow’s filter in TargetSummary', '/orgs/sites', {
    open: () => { render(<TargetSummary partnerWide={false} orgId={ORG.id} target={{ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: 'r200' }] } }} />); },
    last: () => screen.queryByText(/Row 200/) !== null,
    failed: () => screen.queryByTestId('flow-form-target-names-failed') !== null,
  }],
];

beforeEach(() => {
  vi.useFakeTimers();
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  useAuthStore.setState({ user: { id: 'me', email: 'me@example.com', permissions: [{ resource: '*', action: '*' }] } as never });
  useOrgStore.setState({ currentOrgId: ORG.id, allOrgs: false, organizationsLoaded: true, error: null, organizations: [ORG] } as never);
  fetchWithAuth.mockReset().mockImplementation(serve);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(readers)('%s', (_name, path, { open, last, failed }) => {
  it('are read to the end when each page takes 20 seconds', async () => {
    slow = { path, takes: [20_000, 20_000, 20_000] };
    await open();
    await pass(59_000);
    expect({ last: last(), failed: failed() }).toEqual({ last: false, failed: false });
    await pass(1_500);
    expect({ last: last(), failed: failed() }).toEqual({ last: true, failed: false });
  });

  it('are a failed read when one page gets no answer for 30 seconds', async () => {
    slow = { path, takes: [20_000] };
    await open();
    await pass(49_000);
    expect(failed()).toBe(false);
    await pass(1_500);
    expect(failed()).toBe(true);
  });

  it('ends its request when the page is left', async () => {
    slow = { path, takes: [] };
    await open();
    await pass(1_000);
    const signal = fetchWithAuth.mock.calls.find(([url]) => String(url).startsWith(path))![1]?.signal as AbortSignal | undefined;
    cleanup();
    await pass(0);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
