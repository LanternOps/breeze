import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// What /patches says about the ring in view when a read about the rings fails,
// is refused, comes without its list or answers late.

const h = vi.hoisted(() => ({ scope: 'partner' as 'partner' | 'organization' }));
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }) }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }), hasPermission: () => true }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: h.scope, partnerId: h.scope === 'partner' ? 'p1' : null, orgId: h.scope === 'organization' ? 'org-1' : null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

import PatchesPage from './PatchesPage';
import { ringRow } from './ringListTestKit';
import { listsRead, withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const HELD = '/update-rings/held-indefinitely';
const listOf = (ringId: string, held = false) => `/update-rings/${ringId}/patches?view=catalog${held ? '&held=indefinitely' : ''}`;
const ring = (id: string, name: string) => ({ id, name, enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 0, autoApprove: { enabled: false } });
const patch = (id: string, title: string) => ({ id, title, severity: 'critical', source: 'microsoft', os: 'windows', approvalStatus: 'pending' });

type Answer = () => Promise<Response>;
const ok = (body: unknown): Answer => async () => new Response(JSON.stringify(body), { status: 200 });
const status = (code: number): Answer => async () => new Response(JSON.stringify({ error: 'x' }), { status: code });
let answers: Record<string, Answer>;
const readsOf = (url: string) => [...vi.mocked(fetchWithAuth).mock.calls.map(([u]) => String(u)), ...listsRead(vi.mocked(fetchWithAuth))].filter((u) => u === url).length;
const open = (hash: string) => {
  window.history.replaceState({}, '', `/#${hash}`);
  render(<PatchesPage />);
};
const ringChoice = () => document.getElementById('patch-ring-selector') as HTMLSelectElement;
const settled = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });

beforeEach(() => {
  vi.clearAllMocks();
  h.scope = 'partner';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answers = {
    '/update-rings': ok({ data: [ring(A, 'Broad'), ring(B, 'Pilot')] }),
    [HELD]: ok({ data: [{ ringId: A, patchCount: 3, deviceCount: 7 }] }),
    '/patches?view=catalog': ok({ data: [patch('p1', 'Update one')], counts: { microsoft: 1 } }),
    [listOf(A, true)]: ok({ data: [patch('p1', 'Update one')], counts: { microsoft: 1 } }),
    [listOf(B)]: ok({ data: [patch('p2', 'Update two')], counts: { microsoft: 1 } }),
  };
  withCatalog(vi.mocked(fetchWithAuth)).mockImplementation((input) => (answers[String(input)] ?? ok({ data: [] }))());
});

describe('the counts of patches a ring holds indefinitely', () => {
  it.each<[string, Answer]>([
    ['a server fault', status(500)],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an answer without the list', ok({})],
  ])('%s is said, never a zero, and Retry reads only the counts', async (_name, failure) => {
    answers[HELD] = failure;
    open('rings');
    const notice = await screen.findByTestId('update-rings-held-failed');
    const row = await ringRow(A);
    const column = [...row.closest('table')!.querySelectorAll('th')].findIndex((head) => head.textContent === 'Held indefinitely');
    expect(row.children[column]).not.toHaveTextContent('0');
    answers[HELD] = ok({ data: [{ ringId: A, patchCount: 3, deviceCount: 7 }] });
    fireEvent.click(notice.querySelector('button')!);
    await waitFor(() => expect(screen.queryByTestId('update-rings-held-failed')).toBeNull());
    await waitFor(() => expect(row.children[column]).toHaveTextContent('3'));
    expect(readsOf('/update-rings')).toBe(1);
  });

  it('a refusal offers no Retry', async () => {
    answers[HELD] = status(403);
    open('rings');
    expect((await screen.findByTestId('update-rings-held-denied')).querySelector('button')).toBeNull();
    expect(screen.queryByTestId('update-rings-held-failed')).toBeNull();
  });
});

describe('the ring in view', () => {
  it('without held patches: nothing matches, and "clear filters" shows the ring again', async () => {
    answers[listOf(A, true)] = ok({ data: [], counts: {} });
    answers[listOf(A)] = ok({ data: [patch('p1', 'Update one')], counts: { microsoft: 1 } });
    open(`patches&held=${A}`);
    const clear = await screen.findByRole('button', { name: 'Clear filters' });
    expect(screen.queryByText('No patches yet')).toBeNull();
    fireEvent.click(clear);
    expect(await screen.findAllByText('Update one')).not.toHaveLength(0);
    expect(screen.queryByTestId('patches-held-notice')).toBeNull();
  });

  it('is not shown as "All rings" while its name is not known, and all rings can be chosen', async () => {
    answers['/update-rings'] = status(500);
    open(`patches&held=${A}`);
    await screen.findByTestId('patch-ring-selector-failed');
    await screen.findAllByText('Update one');
    expect(ringChoice().value).toBe(A);
    const before = readsOf('/patches?view=catalog');
    fireEvent.change(ringChoice(), { target: { value: '' } });
    await waitFor(() => expect(readsOf('/patches?view=catalog')).toBe(before + 1));
    expect(ringChoice().selectedOptions[0]!.textContent).toBe('All Rings');
  });

  it('takes no approval for rows of the ring before, while its own list is read', async () => {
    open(`patches&held=${A}`);
    await screen.findByRole('option', { name: /Pilot/ });
    await screen.findAllByText('Update one');
    fireEvent.click(screen.getAllByRole('button', { name: 'Select Update one' })[0]!);
    expect(screen.getByTestId('patch-bulk-approve')).toBeEnabled();
    answers[listOf(B)] = () => new Promise(() => {});
    fireEvent.change(ringChoice(), { target: { value: B } });
    await screen.findByTestId('patch-list-loading');
    // The ticks were of the ring before.
    expect(screen.queryByTestId('patch-bulk-approve')).toBeNull();
    expect(screen.queryByTestId('patch-bulk-decline')).toBeNull();
  });

  it('keeps its list when the read of the ring before fails late', async () => {
    let fail!: (err: unknown) => void;
    answers[listOf(A, true)] = () => new Promise((_done, reject) => { fail = reject; });
    open(`patches&held=${A}`);
    await screen.findByRole('option', { name: /Pilot/ });
    fireEvent.change(ringChoice(), { target: { value: B } });
    await screen.findAllByText('Update two');
    fail(new TypeError('Failed to fetch'));
    await settled();
    expect(screen.queryAllByText('Update two')).not.toHaveLength(0);
    expect(screen.queryByTestId('patch-list-failed')).toBeNull();
  });
});

describe('an answer without its list is a failed read', () => {
  it.each([['/update-rings', 'rings', 'No update rings found.'], ['/patches?view=catalog', 'patches', 'No patches yet']])('%s', async (url, tab, none) => {
    answers[url] = ok({ pagination: {} });
    open(tab);
    expect(await screen.findByRole('button', { name: /retry|try again/i })).toBeInTheDocument();
    expect(screen.queryByText(none)).toBeNull();
  });
});

describe('an organization user, who is refused the rings on every visit', () => {
  it.each(['patches', 'compliance'])('reads nothing about it on the %s tab', async (tab) => {
    h.scope = 'organization';
    answers['/update-rings'] = status(403);
    open(tab);
    await waitFor(() => expect(readsOf('/update-rings')).toBe(1));
    await settled();
    expect(screen.queryByTestId('patch-ring-selector-denied')).toBeNull();
    expect(ringChoice().selectedOptions[0]!.textContent).toBe('All Rings');
  });
});
