import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }) }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

import PatchesPage from './PatchesPage';
import { listsRead, withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';

type Answer = () => Promise<Response>;
const ok = (body: unknown): Answer => async () => new Response(JSON.stringify(body), { status: 200 });
const status = (code: number): Answer => async () => new Response(JSON.stringify({ error: 'x' }), { status: code });
const offline: Answer = async () => { throw new TypeError('Failed to fetch'); };
const FAULTS: [string, Answer][] = [['a network error', offline], ['a 500', status(500)]];

const RINGS = ok({ data: [
  { id: 'ring-1', name: 'Pilot', enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 0, autoApprove: { enabled: false } },
] });
const row = (id: string, title: string) => ({ id, title, severity: 'critical', source: 'microsoft', os: 'windows', approvalStatus: 'pending' });
const PATCHES = ok({ data: [row('patch-1', 'Critical Security Update')], counts: { microsoft: 1 } });

let answers: Record<string, Answer>;
const calls = (url: string) => [...vi.mocked(fetchWithAuth).mock.calls.map(([u]) => String(u)), ...listsRead(vi.mocked(fetchWithAuth))].filter((u) => u === url).length;
const open = (hash: string) => {
  window.history.replaceState({}, '', `/#${hash}`);
  render(<PatchesPage />);
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answers = { '/update-rings': RINGS, '/patches?view=catalog': PATCHES };
  withCatalog(vi.mocked(fetchWithAuth)).mockImplementation((input) => (answers[String(input)] ?? ok({}))());
});

describe('update rings that cannot be read (/patches F2)', () => {
  it.each(FAULTS)('%s: the patch details say so, never "none configured", and Retry reads the rings again', async (_name, fault) => {
    answers['/update-rings'] = fault;
    open('patches/patch-1');
    const drawer = await screen.findByTestId('patch-details-drawer');
    const failed = await within(drawer).findByTestId('patch-details-rings-failed');
    expect(failed).toHaveTextContent('The update rings could not be loaded.');
    expect(screen.queryByText('No update rings configured.')).toBeNull();

    answers['/update-rings'] = RINGS;
    const patchReads = calls('/patches?view=catalog');
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await within(drawer).findByTestId('patch-details-ring-ring-1')).toBeTruthy();
    expect(calls('/patches?view=catalog')).toBe(patchReads);
  });

  it.each(FAULTS)('%s: the ring choice says so beside "all rings"', async (_name, fault) => {
    answers['/update-rings'] = fault;
    open('patches');
    const failed = await screen.findByTestId('patch-ring-selector-failed');
    answers['/update-rings'] = RINGS;
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: /Pilot/ })).toBeTruthy();
    expect(screen.queryByTestId('patch-ring-selector-failed')).toBeNull();
  });

  it('a refusal says that access is missing and offers no Retry, on every place', async () => {
    answers['/update-rings'] = status(403);
    open('patches/patch-1');
    const drawer = await screen.findByTestId('patch-details-drawer');
    const denied = await within(drawer).findByTestId('patch-details-rings-failed');
    expect(denied).toHaveTextContent('Access denied');
    expect(within(denied).queryByRole('button')).toBeNull();
    const selector = screen.getByTestId('patch-ring-selector-denied');
    expect(selector).toHaveTextContent("You don't have permission to view this.");
    expect(within(selector).queryByRole('button')).toBeNull();
  });

  it('the Update rings tab draws the failure in place of the table', async () => {
    answers['/update-rings'] = status(500);
    open('rings');
    const failed = await screen.findByTestId('update-rings-failed');
    expect(screen.queryByText('No update rings found.')).toBeNull();
    answers['/update-rings'] = RINGS;
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('Pilot')).length).toBeGreaterThan(0);
  });
});

describe('a link to a patch outside the loaded list (/patches F6)', () => {
  const url = '/patches/patch-9';

  it('reads the patch by its id', async () => {
    answers[url] = ok(row('patch-9', 'Older Update'));
    open('patches/patch-9');
    expect(await within(await screen.findByTestId('patch-details-drawer')).findByText('Older Update')).toBeTruthy();
  });

  it.each([404, 400])('a %s says that there is no such patch', async (code) => {
    answers[url] = status(code);
    open('patches/patch-9');
    const missing = await screen.findByTestId('patch-details-not-found');
    expect(missing).toHaveTextContent('This patch was not found');
    expect(missing).toHaveTextContent('not in your catalog');
    expect(within(missing).queryByRole('button')).toBeNull();
    expect(within(missing).getByRole('link')).toHaveAttribute('href', '/patches#patches');
  });

  it.each([...FAULTS, ['an answer without the patch', ok({})] as [string, Answer]])('%s is said, with Retry', async (_name, fault) => {
    answers[url] = fault;
    open('patches/patch-9');
    const failed = await screen.findByTestId('patch-details-failed');
    answers[url] = ok(row('patch-9', 'Older Update'));
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Older Update')).toBeTruthy();
  });

  it('a refusal offers no Retry', async () => {
    answers[url] = status(403);
    open('patches/patch-9');
    const denied = await screen.findByTestId('patch-details-failed');
    expect(denied).toHaveTextContent('Access denied');
    expect(within(denied).queryByRole('button')).toBeNull();
  });
});

describe('the patch list without rows (/patches F12)', () => {
  it('no patches at all: says so, with a scan as the next step', async () => {
    answers['/patches?view=catalog'] = ok({ data: [] });
    open('patches');
    const empty = await screen.findByTestId('patch-list-empty');
    expect(empty).toHaveTextContent('No patches yet');
    expect(empty).not.toHaveTextContent(/filter/i);
    fireEvent.click(within(empty).getByTestId('patch-list-empty-scan'));
    await waitFor(() => expect(calls('/devices?limit=100&page=1')).toBe(1));
  });

  it('a search or a source chip without a match offers Clear, which clears both', async () => {
    open('patches');
    await screen.findAllByText('Critical Security Update');
    fireEvent.click(screen.getByTestId('patches-filter-apple'));
    expect(await screen.findByTestId('patch-list-no-match')).toHaveTextContent('No patches match');
    expect(screen.queryByTestId('patch-list-empty')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'zzz' } });
    fireEvent.click(screen.getByTestId('patch-list-no-match-clear-filters'));
    expect(await screen.findAllByText('Critical Security Update')).not.toHaveLength(0);
  });

  it.each(FAULTS)('%s: no zeros, no empty text, and Retry shows the rows', async (_name, fault) => {
    answers['/patches?view=catalog'] = fault;
    open('patches');
    const failed = await screen.findByTestId('patch-list-failed');
    expect(screen.queryByTestId('patch-list-empty')).toBeNull();
    expect(screen.getByTestId('patches-filter-microsoft').textContent).toBe('Microsoft');
    expect(screen.queryByText(/\b0 of 0\b/)).toBeNull();
    answers['/patches?view=catalog'] = PATCHES;
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('Critical Security Update')).length).toBeGreaterThan(0);
    expect(screen.getByTestId('patches-filter-microsoft')).toHaveTextContent('Microsoft (1)');
  });

  it('a refusal says that access is missing', async () => {
    answers['/patches?view=catalog'] = status(403);
    open('patches');
    const denied = await screen.findByTestId('patch-list-failed');
    expect(denied).toHaveTextContent('Access denied');
    expect(within(denied).queryByRole('button')).toBeNull();
  });
});

describe('rows that are read again', () => {
  const DECLINED = { '/patches/patch-1/decline': ok({ id: 'patch-1', status: 'declined' }) };
  /** The list answers with `then` from the moment the ticks are checked and the question is open. */
  const declineIt = async (then: (typeof answers)[string]) => {
    fireEvent.click(screen.getAllByRole('button', { name: 'Select Critical Security Update' })[0]!);
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    const confirm = await screen.findByTestId('confirm-bulk-decline');
    answers['/patches?view=catalog'] = then;
    fireEvent.click(confirm);
  };

  it.each(FAULTS)('%s: the patches stay under a notice, and Retry reads them again', async (_name, fault) => {
    Object.assign(answers, DECLINED);
    open('patches');
    await screen.findAllByText('Critical Security Update');
    await declineIt(fault);
    const notice = await screen.findByTestId('patch-list-stale-error');
    expect(screen.getAllByText('Critical Security Update').length).toBeGreaterThan(0);
    answers['/patches?view=catalog'] = ok({ data: [row('patch-2', 'Another Update')] });
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('Another Update')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('patch-list-stale-error')).toBeNull();
  });

  it('a refusal takes them off the screen', async () => {
    Object.assign(answers, DECLINED);
    open('patches');
    await screen.findAllByText('Critical Security Update');
    await declineIt(status(403));
    expect(await screen.findByTestId('patch-list-failed')).toHaveTextContent(/access/i);
    expect(screen.queryAllByText('Critical Security Update')).toHaveLength(0);
  });

  it('an ended session does not say that there are no patches', async () => {
    answers['/patches?view=catalog'] = status(401);
    open('patches');
    await waitFor(() => expect(calls('/patches?view=catalog')).toBe(1));
    expect(await screen.findByTestId('patch-list-loading')).toBeTruthy();
    expect(screen.queryByText('No patches yet')).toBeNull();
  });
});
