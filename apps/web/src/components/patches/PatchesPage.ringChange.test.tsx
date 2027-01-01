import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import '@/lib/i18n';

// #14895: what is open or under way when the list under it becomes another one:
// a review, its question, an answer that comes late, a bulk run.
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }), hasPermission: () => true }));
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
import { showToast } from '../shared/Toast';
import { encodeListFilter } from '../shared/list/useListHashState';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ring = (id: string, name: string) => ({ id, name, enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 0, autoApprove: { enabled: false } });
const patch = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, title: `Update ${id}`, severity: 'critical', source: 'microsoft', os: 'windows', approvalStatus: 'pending', releaseDate: '2026-01-02', ...over });
const CATALOG = [
  patch('win', { packageId: 'KB5034441', cveIds: ['CVE-2026-1111'] }),
  patch('win-low', { severity: 'low' }),
  patch('mac', { source: 'apple', os: 'macos' }),
  patch('deb', { severity: 'low', source: 'linux', os: 'linux', approvalStatus: 'approved' }),
];

type Answer = () => Promise<Response>;
const ok = (body: unknown): Answer => async () => new Response(JSON.stringify(body), { status: 200 });
let answers: Record<string, Answer>;
const listOf = (ringId: string, held = false) => `/update-rings/${ringId}/patches?view=catalog${held ? '&held=indefinitely' : ''}`;
const posted = (url: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([asked]) => String(asked) === url).map(([, init]) => JSON.parse(String(init?.body)));

const filtersOf = (...conditions: Array<[string, unknown, string?]>) =>
  `patches.filters=${encodeListFilter({ operator: 'AND', conditions: conditions.map(([field, value, operator = 'equals']) => ({ field, operator, value })) } as FilterConditionGroup)}`;

const open = async (hash: string) => {
  window.history.replaceState({}, '', `/patches#${hash}`);
  const view = render(<PatchesPage />);
  await screen.findByRole('option', { name: /Pilot/ });
  return view;
};
const table = () => screen.queryByTestId('responsive-table-desktop');
const rows = () => (table() ? [...table()!.querySelectorAll('tbody td .font-medium.text-foreground')].map((title) => title.textContent!.replace('Update ', '')) : []);
const shows = (...ids: string[]) => waitFor(() => expect(rows()).toEqual(ids));
const tick = (id: string) => fireEvent.click(within(table()!).getByRole('button', { name: `Select Update ${id}` }));
const chooseRing = (id: string) => fireEvent.change(document.getElementById('patch-ring-selector')!, { target: { value: id } });
/** A link followed, or Back: the address changes under the page. */
const follow = (hash: string) => act(async () => {
  window.location.hash = hash;
  await new Promise((done) => setTimeout(done, 20));
});

beforeEach(() => {
  vi.clearAllMocks();
  answers = {
    '/update-rings': ok({ data: [ring(A, 'Broad'), ring(B, 'Pilot')] }),
    '/patches?view=catalog': ok({ data: CATALOG }),
    [listOf(A)]: ok({ data: CATALOG }),
    [listOf(B)]: ok({ data: CATALOG.slice(0, 2) }),
    [listOf(A, true)]: ok({ data: CATALOG.slice(0, 2) }),
  };
  withCatalog(vi.mocked(fetchWithAuth)).mockImplementation((input) => (answers[String(input)] ?? ok({}))());
});

const back = () => act(async () => { window.history.back(); await new Promise((done) => setTimeout(done, 60)); });
const pressReview = (id: string) => fireEvent.click(within(table()!).getByTestId(`patch-row-${id}-review`));
const submit = () => fireEvent.click(screen.getByTestId('patch-approval-submit'));
const question = () => screen.queryByTestId('confirm-fleet-action');
const inReview = (title: string) => expect(screen.getByTestId('patch-approval-submit').closest('[role=dialog]')).toHaveTextContent(title);
const sent = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'POST');
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
const errors = () => vi.mocked(showToast).mock.calls.map(([toast]) => toast).filter((toast) => toast.type === 'error').map((toast) => toast.message);
/** An endpoint whose answer the test gives later. */
const later = (url: string) => {
  const waiting: Array<(response: Response) => void> = [];
  answers[url] = () => new Promise((done) => { waiting.push(done); });
  return (body: unknown, status = 200) => act(async () => {
    waiting.shift()!(new Response(JSON.stringify(body), { status }));
    await new Promise((done) => setTimeout(done, 20));
  });
};

describe('the question of a review', () => {
  const openQuestionThenBack = async () => {
    answers['/patches?view=catalog'] = ok({ data: [...CATALOG, patch('done', { approvalStatus: 'approved' })] });
    await open('patches');
    await waitFor(() => expect(rows()).toHaveLength(5));
    await follow(`#patches&held=${A}`);
    await shows('win', 'win-low');
    pressReview('win');
    submit();
    expect(question()).toBeInTheDocument();
    await back();
    expect(window.location.hash).toBe('#patches');
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(question()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  };

  it('is closed with the review, and is not there over the review of another patch', async () => {
    await openQuestionThenBack();
    pressReview('mac');
    await settle();
    inReview('Update mac');
    expect(question()).toBeNull();
    expect(sent()).toEqual([]);
  });

  it('is not there over the Unapprove of another patch', async () => {
    await openQuestionThenBack();
    fireEvent.click(within(table()!).getByTestId('patch-row-done-unapprove'));
    await settle();
    inReview('Update done');
    expect(question()).toBeNull();
    expect(sent()).toEqual([]);
  });

  it('names the patch and the ring', async () => {
    await open(`patches&ring=${A}`);
    await shows('win', 'win-low', 'mac', 'deb');
    pressReview('mac');
    submit();
    const text = question()!.closest('[role=alertdialog], [role=dialog]')!;
    expect(text).toHaveTextContent('Update mac');
    expect(text).toHaveTextContent('Broad');
  });
});

describe('the answer to a review that comes after another ring was chosen', () => {
  const approveInRing = async (id: string) => {
    await open(`patches&ring=${A}`);
    await shows('win', 'win-low', 'mac', 'deb');
    pressReview(id);
    submit();
    fireEvent.click(question()!);
    await waitFor(() => expect(sent()).toHaveLength(1));
  };

  it('is not assumed for the rows of this ring: they are read again', async () => {
    const answer = later('/patches/win/approve');
    await approveInRing('win');
    chooseRing(B);
    await shows('win', 'win-low');
    const reads = () => listsRead(vi.mocked(fetchWithAuth)).filter((list) => list === listOf(B)).length;
    expect(reads()).toBe(1);
    await answer({ success: true });
    await waitFor(() => expect(reads()).toBe(2));
    await shows('win', 'win-low');
    expect(within(table()!).getByTestId('patch-row-win-approval')).toHaveTextContent('Not approved');
    expect(JSON.parse(String(sent()[0]![1]?.body))).toMatchObject({ ringId: A });
  });

  it.each(['mac', 'win'])('does not close the review of %s opened since, back in the first ring', async (next) => {
    const answer = later('/patches/win/approve');
    await approveInRing('win');
    chooseRing(B);
    await shows('win', 'win-low');
    chooseRing(A);
    await shows('win', 'win-low', 'mac', 'deb');
    pressReview(next);
    fireEvent.click(screen.getByTestId('patch-approval-action-decline'));
    await answer({ success: true });
    inReview(`Update ${next}`);
    expect(screen.getByTestId('patch-approval-action-decline')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a failure is told with the name of its patch, not in the review opened since', async () => {
    const answer = later('/patches/win/approve');
    await approveInRing('win');
    chooseRing(B);
    await shows('win', 'win-low');
    chooseRing(A);
    await shows('win', 'win-low', 'mac', 'deb');
    pressReview('mac');
    await answer({ error: 'Ring is locked' }, 409);
    inReview('Update mac');
    expect(screen.getByTestId('patch-approval-submit').closest('[role=dialog]')).not.toHaveTextContent('Ring is locked');
    expect(errors()).toEqual([expect.stringMatching(/Update win.*Ring is locked/)]);
  });

  it('does not end the sending of the review opened since', async () => {
    const first = later('/patches/win/approve');
    await approveInRing('win');
    chooseRing(B);
    await shows('win', 'win-low');
    const second = later('/patches/win-low/approve');
    pressReview('win-low');
    submit();
    fireEvent.click(question()!);
    await waitFor(() => expect(sent()).toHaveLength(2));
    await first({ error: 'no' }, 500);
    expect(screen.getByTestId('patch-approval-submit')).toBeDisabled();
    await second({ success: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a failure in the review that is still open stays in it, as before', async () => {
    const answer = later('/patches/win/approve');
    await approveInRing('win');
    await answer({ error: 'Ring is locked' }, 409);
    expect(screen.getByTestId('patch-approval-submit').closest('[role=dialog]')).toHaveTextContent('Ring is locked');
    expect(errors()).toEqual(['Ring is locked']);
  });
});

describe('a bulk run', () => {
  const approve = async (id: string) => {
    tick(id);
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(posted('/patches/bulk-approve')).toHaveLength(1));
  };

  it.each<[string, string, RegExp]>([
    ['a ring', `patches&ring=${A}`, /Broad.*Failed to approve/],
    ['all rings', 'patches', /all rings.*Failed to approve/i],
  ])('that fails in %s after another ring was chosen says where', async (_name, from, message) => {
    const answer = later('/patches/bulk-approve');
    await open(from);
    await shows('win', 'win-low', 'mac', 'deb');
    await approve('win');
    await follow(`#patches&ring=${B}`);
    await shows('win', 'win-low');
    await answer({}, 500);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
  });

  it('that fails after its tab was left says so, and in which ring', async () => {
    const answer = later('/patches/bulk-approve');
    await open(`patches&ring=${A}`);
    await shows('win', 'win-low', 'mac', 'deb');
    await approve('win');
    await follow('#jobs');
    expect(table()).toBeNull();
    await answer({}, 500);
    expect(errors()).toEqual([expect.stringMatching(/Broad.*Failed to approve/)]);
  });

  it('that fails under its own list says only what failed, until the view changes', async () => {
    answers['/patches/bulk-approve'] = async () => new Response('{}', { status: 500 });
    await open(`patches&ring=${A}`);
    await shows('win', 'win-low', 'mac', 'deb');
    await approve('win');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Failed to approve');
    expect(alert).not.toHaveTextContent('Broad');
    fireEvent.click(screen.getByTestId('patches-filter-apple'));
    await shows('mac');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('names the ring of its question in every request, also after another one was chosen', async () => {
    const answer = later('/patches/bulk-approve');
    const many = Array.from({ length: 201 }, (_, i) => patch(String(i).padStart(3, '0')));
    answers[listOf(A)] = async () => new Response(JSON.stringify({ data: many }));
    await open(`patches&ring=${A}`);
    await waitFor(() => expect(rows()).toHaveLength(25));
    tick('000');
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    await screen.findByText('201 selected');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(posted('/patches/bulk-approve')).toHaveLength(1));
    await follow(`#patches&ring=${B}`);
    await shows('win', 'win-low');
    await answer({ approved: many.slice(0, 200).map(({ id }) => id), failed: [] });
    await waitFor(() => expect(posted('/patches/bulk-approve')).toHaveLength(2));
    expect(posted('/patches/bulk-approve').map(({ ringId }) => ringId)).toEqual([A, A]);
    await answer({ approved: ['200'], failed: [] });
  });
});

describe('ticked rows while the list is read again', () => {
  const scan = async () => {
    answers['/patches/scan'] = ok({ success: true, queuedCommandIds: ['c1'], dispatchedCommandIds: ['c1'], deviceCount: 1, failedDeviceIds: [] });
    answers['/devices?limit=100&page=1'] = ok({ data: [{ id: 'd1', orgId: 'o1' }], pagination: { total: 1 } });
    fireEvent.click(screen.getByTestId('patch-run-scan'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
  };

  it('the bulk buttons are there and off until the rows are known', async () => {
    await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    tick('win');
    tick('deb');
    const buttons = () => ['patch-bulk-approve', 'patch-bulk-decline', 'patch-bulk-deploy'].map((id) => screen.getByTestId(id));
    for (const button of buttons()) expect(button).toBeEnabled();
    const answer = later('/patches?view=catalog');
    await scan();
    await waitFor(() => expect(screen.getByTestId('patch-list-rows')).toHaveAttribute('aria-busy', 'true'));
    for (const button of buttons()) expect(button).toBeDisabled();
    await answer({ data: CATALOG });
    await shows('win', 'win-low', 'mac', 'deb');
    for (const button of buttons()) expect(button).toBeEnabled();
  });

  it('one that its new status took out of the filter is not ticked when it comes back', async () => {
    answers['/patches/bulk-approve'] = () => {
      answers['/patches?view=catalog'] = ok({ data: CATALOG.map((row) => (row.id === 'win' ? { ...row, approvalStatus: 'approved' } : row)) });
      return ok({ approved: ['win'], failed: ['win-low'] })();
    };
    await open(`patches&${filtersOf(['status', 'pending'])}`);
    await shows('win', 'win-low', 'mac');
    tick('win');
    tick('win-low');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await shows('win-low', 'mac');
    answers['/patches?view=catalog'] = ok({ data: CATALOG });
    await scan();
    await shows('win', 'win-low', 'mac');
    expect(screen.getByText(/\d+ selected/)).toHaveTextContent('1 selected');
  });
});

describe('under a ring', () => {
  // A row as GET /update-rings/:id/patches answers it.
  const ringRow = (id: string, over: Record<string, unknown>) => ({
    id, title: `Update ${id}`, description: null, source: 'third_party', externalId: `ext-${id}`, packageId: null, version: '1.0', cveIds: null,
    severity: 'critical', severitySource: null, category: 'application', osTypes: ['windows'], inferredOs: 'windows', releaseDate: '2026-01-02',
    requiresReboot: false, downloadSizeMb: null, createdAt: '2026-01-02T00:00:00.000Z', outstandingDeviceCount: 1, os: 'windows',
    approvalStatus: 'pending', approvalScope: null, deferUntil: null, approvedByRing: false, ...over,
  });

  it.each([['Mozilla.Firefox', 'fox'], ['cve-2026-7777', 'chrome']])('the search finds a patch by %s', async (text, id) => {
    answers[listOf(A)] = ok({ data: [ringRow('fox', { packageId: 'Mozilla.Firefox' }), ringRow('chrome', { cveIds: ['CVE-2026-7777'] })] });
    await open(`patches&ring=${A}`);
    await shows('fox', 'chrome');
    const box = screen.getByTestId('patches-filter-bar-search');
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await shows(id);
  });

  it('a status filter works among the patches it holds indefinitely', async () => {
    answers[listOf(A, true)] = ok({ data: [ringRow('one', {}), ringRow('two', { approvalStatus: 'deferred', deferUntil: null })] });
    await open(`patches&held=${A}&${filtersOf(['status', 'deferred'])}`);
    await shows('two');
    expect(screen.getByTestId('patches-held-chip')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 patches')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('patches-filter-bar-chip-status-remove'));
    await shows('one', 'two');
    expect(window.location.hash).toBe(`#patches&held=${A}`);
  });
});

it.each(['', '#123456789'])('Back to another page leaves its address alone (%s)', async (other) => {
  window.history.replaceState({}, '', `/quick-support${other}`);
  window.history.pushState({}, '', `/patches#patches&ring=${A}&${filtersOf(['severity', 'low'])}`);
  render(<PatchesPage />);
  await shows('win-low', 'deb');
  await back();
  expect(window.location.pathname + window.location.hash).toBe(`/quick-support${other}`);
});
