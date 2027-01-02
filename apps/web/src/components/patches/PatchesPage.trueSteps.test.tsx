import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import './wideTabsTestKit';
import '@/lib/i18n';

// Deploy keeps the chosen patches, and a bulk decline says what it clears.

const showToast = vi.fn();
vi.mock('../../components/shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import PatchesPage from './PatchesPage';
import { deleteItem } from './ringListTestKit';
import { listsRead, withCatalog } from './patchCatalogTestKit';
import { PatchBulkDeclineDialog } from './PatchBulkDeclineDialog';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme Corp' }] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

const fetchMock = withCatalog(vi.mocked(fetchWithAuth));
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

const row = (id: string, title: string, approvalStatus: string, over: Record<string, unknown> = {}) => ({
  id, title, approvalStatus, severity: 'critical', source: 'microsoft', os: 'windows',
  releaseDate: '2026-04-01T00:00:00.000Z', ...over,
});
const PATCHES = [
  row('p-a', 'Alpha Update', 'approved', { outstandingDeviceCount: 3 }),
  row('p-b', 'Beta Update', 'approved'),
  row('p-c', 'Gamma Update', 'pending'),
];
const RING = { id: 'ring-1', name: 'Pilot', ringOrder: 0, deferralDays: 0, enabled: true, deviceCount: 4 };

type Decline = (id: string) => Response | Promise<Response>;
function serve(
  decline: Decline = (id) => json({ id, status: 'declined' }),
  patches: unknown[] | (() => unknown[]) = PATCHES,
  approve: () => Response = () => json({ approved: [], failed: [] }),
) {
  let rings = [RING];
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/update-rings') return json({ data: rings });
    if (url === '/update-rings/ring-1/linked-policies') return json({ linkedPolicies: [] });
    if (url === '/update-rings/ring-1' && init?.method === 'DELETE') { rings = []; return json({ success: true }); }
    if (url.startsWith('/patches?') || url.startsWith('/update-rings/ring-1/patches')) return json({ data: typeof patches === 'function' ? patches() : patches });
    if (url === '/patches/bulk-approve') return approve();
    if (url.startsWith('/patches/compliance')) return json({ data: { totalDevices: 0, compliantDevices: 0, devices: [] } });
    const declined = /^\/patches\/([^/]+)\/decline$/.exec(url);
    if (declined) return decline(declined[1]!);
    return json({}, 404);
  });
}
const declines = () =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/decline'))
    .map(([url, init]) => [String(url).split('/')[2], JSON.parse(String(init?.body))]);
const tick = (title: string) => fireEvent.click(desktop().getByRole('button', { name: `Select ${title}` }));

async function open() {
  render(<PatchesPage />);
  await screen.findAllByText('Alpha Update');
}

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  window.history.replaceState({}, '', '/patches#patches');
});

describe('Deploy on approved patches', () => {
  it('opens the Compliance tab with the chosen patch named, and does not claim success', async () => {
    serve();
    await open();
    fireEvent.click(desktop().getByTestId('patch-row-p-a-deploy'));

    const choice = await screen.findByTestId('patch-install-choice');
    expect(within(choice).getByRole('heading')).toHaveTextContent('Install Alpha Update on…');
    // The bulk install takes devices, not patches: the page says what it really installs.
    expect(choice).toHaveTextContent(/all the approved patches it is due/i);
    // How many devices need it, with their names on click.
    expect(within(choice).getByTestId('patch-row-p-a-devices')).toHaveTextContent('3');
    expect(screen.getByTestId('patch-tab-compliance')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tablist')).toHaveAccessibleName(/patch/i);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'info' }));
  });

  it('is not said to be installed for another ring, which can have declined it', async () => {
    serve();
    await open();
    fireEvent.click(desktop().getByTestId('patch-row-p-a-deploy'));
    await screen.findByTestId('patch-install-choice');
    fireEvent.change(await screen.findByRole('combobox', { name: /ring/i }), { target: { value: 'ring-1' } });
    await waitFor(() => expect(screen.queryByTestId('patch-install-choice')).toBeNull());
    fireEvent.change(await screen.findByRole('combobox', { name: /ring/i }), { target: { value: '' } });
    expect(await screen.findByTestId('patch-install-choice')).toHaveTextContent('Install Alpha Update on…');
  });

  it('makes one call for the ticked patches and keeps all of the approved ones', async () => {
    serve();
    await open();
    tick('Alpha Update');
    tick('Beta Update');
    tick('Gamma Update');
    fireEvent.click(screen.getByTestId('patch-bulk-deploy'));

    const choice = await screen.findByTestId('patch-install-choice');
    expect(within(choice).getByRole('heading')).toHaveTextContent('Install 2 patches on…');
    expect(choice).toHaveTextContent('Alpha Update');
    expect(choice).toHaveTextContent('Beta Update');
    expect(choice).not.toHaveTextContent('Gamma Update');
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('keeps the choice across tabs until it is dismissed', async () => {
    serve();
    await open();
    fireEvent.click(desktop().getByTestId('patch-row-p-a-deploy'));
    await screen.findByTestId('patch-install-choice');
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    expect(screen.queryByTestId('patch-install-choice')).toBeNull();
    fireEvent.click(screen.getByTestId('patch-tab-compliance'));
    fireEvent.click(within(await screen.findByTestId('patch-install-choice')).getByTestId('patch-install-choice-dismiss'));
    expect(screen.queryByTestId('patch-install-choice')).toBeNull();
  });

  it('drops a patch from the choice once it is declined', async () => {
    let alpha = 'approved';
    serve((id) => { alpha = 'declined'; return json({ id, status: 'declined' }); }, () => [row('p-a', 'Alpha Update', alpha)]);
    await open();
    fireEvent.click(desktop().getByTestId('patch-row-p-a-deploy'));
    await screen.findByTestId('patch-install-choice');
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    await screen.findAllByText('Alpha Update');
    tick('Alpha Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(declines()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('confirm-bulk-decline')).toBeNull());
    fireEvent.click(screen.getByTestId('patch-tab-compliance'));
    await waitFor(() => expect(screen.queryByTestId('patch-install-choice')).toBeNull());
  });
});

describe('Decline for ticked patches', () => {
  it('asks first, names the number and says that approvals in all rings are cleared', async () => {
    serve();
    await open();
    tick('Alpha Update');
    tick('Gamma Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Decline 2 patches?');
    expect(within(dialog).getByRole('checkbox', { name: /Clear all ring approvals/ })).toBeChecked();
    expect(dialog).toHaveTextContent(/approvals .* in every update ring are cleared/i);
    expect(declines()).toEqual([]);

    fireEvent.click(within(dialog).getByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(declines()).toEqual([['p-a', { allRings: true }], ['p-c', { allRings: true }]]));
  });

  it('declines in the selected ring alone when the choice is taken off', async () => {
    serve();
    await open();
    fireEvent.change(await screen.findByRole('combobox', { name: /ring/i }), { target: { value: 'ring-1' } });
    await waitFor(() => expect(listsRead(fetchMock)).toContain('/update-rings/ring-1/patches?view=catalog'));
    await screen.findAllByText('Alpha Update');
    tick('Alpha Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('checkbox'));
    expect(dialog).toHaveTextContent(/Declined in the ring Pilot\. .* installing by hand is blocked in every ring/i);
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(declines()).toEqual([['p-a', { ringId: 'ring-1' }]]));
  });

  it('does not preselect all rings when no ticked patch is approved', async () => {
    serve();
    await open();
    tick('Gamma Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Decline 1 patch?');
    expect(within(dialog).getByRole('checkbox')).not.toBeChecked();
    // The newest decision wins in every ring's scope, so the text must not promise that ring approvals keep working.
    expect(dialog).toHaveTextContent(/newer decision overrides them/i);
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(declines()).toEqual([['p-c', {}]]));
  });

  it('sends nothing when it is cancelled, and keeps the ticks', async () => {
    serve();
    await open();
    tick('Alpha Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(declines()).toEqual([]);
    expect(screen.getByTestId('patch-bulk-decline')).toBeInTheDocument();
  });

  it('counts a ring that was not cleared (200 with success false) as a failure', async () => {
    serve((id) => json({ id, success: false, error: 'Declined 1 of 2 ring scope(s)' }));
    await open();
    tick('Alpha Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));
    expect(await screen.findByText('Declined: 0. Failed: 1 (Alpha Update). 1 patch is still selected.')).toBeInTheDocument();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['is lost on the network', () => Promise.reject(new Error('offline'))],
    ['is answered by a gateway', () => json({}, 503)],
  ])('carries on when one request %s, says that its result is not known, and reads the list again', async (_name, noAnswer) => {
    // The list as the server has it: the lost one was declined after all, and one declined patch was approved again since.
    let patches: unknown[] = PATCHES;
    serve((id) => (id === 'p-a' ? noAnswer() : json({ id, status: 'declined' })), () => patches);
    await open();
    tick('Alpha Update');
    tick('Beta Update');
    tick('Gamma Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    const confirm = await screen.findByTestId('confirm-bulk-decline');
    patches = [row('p-a', 'Alpha Update', 'declined'), row('p-b', 'Beta Update', 'declined'), row('p-c', 'Gamma Update', 'approved')];
    fireEvent.click(confirm);

    expect(await screen.findByText('Declined: 2. Failed: 0. No answer, so not known: 1 (Alpha Update). 1 patch is still selected.')).toBeInTheDocument();
    expect(declines().map(([id]) => id)).toEqual(['p-a', 'p-b', 'p-c']);
    // Each row shows what the server has now, not what the run assumes.
    expect(await desktop().findByTestId('patch-row-p-c-deploy')).toBeInTheDocument();
    expect(desktop().queryByTestId('patch-row-p-a-deploy')).toBeNull();
    expect(desktop().queryByTestId('patch-row-p-b-deploy')).toBeNull();
  });

  it('keeps the question open while the run goes on, whatever is pressed', async () => {
    let answer!: (response: Response) => void;
    serve(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await open();
    tick('Alpha Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(declines()).toHaveLength(1));
    fireEvent.keyDown(screen.getByTestId('confirm-bulk-decline'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    answer(json({ id: 'p-a', status: 'declined' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('reads the list of the ring that is selected when the run ends, and marks no row itself', async () => {
    let answer!: (response: Response) => void;
    serve(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await open();
    tick('Alpha Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(declines()).toHaveLength(1));
    fireEvent.change(await screen.findByRole('combobox', { name: /ring/i, hidden: true }), { target: { value: 'ring-1' } });
    const ringReads = () => listsRead(fetchMock).filter((list) => list === '/update-rings/ring-1/patches?view=catalog').length;
    await waitFor(() => expect(ringReads()).toBe(1));
    answer(json({ id: 'p-a', status: 'declined' }));
    await waitFor(() => expect(ringReads()).toBe(2));
    // Alpha is still approved in that ring.
    expect(await desktop().findByTestId('patch-row-p-a-deploy')).toBeInTheDocument();
  });

  it('adds the reason of a refusal to the counts', async () => {
    serve((id) => (id === 'p-a' ? json({ error: 'Not your ring' }, 403) : json({ id, status: 'declined' })));
    await open();
    tick('Alpha Update');
    tick('Beta Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));
    expect(await screen.findByText('Declined: 1. Failed: 1 (Alpha Update). Not your ring. 1 patch is still selected.')).toBeInTheDocument();
  });

  it('forgets the selected ring once it is deleted', async () => {
    serve();
    await open();
    fireEvent.change(await screen.findByRole('combobox', { name: /ring/i }), { target: { value: 'ring-1' } });
    await waitFor(() => expect(listsRead(fetchMock)).toContain('/update-rings/ring-1/patches?view=catalog'));
    fireEvent.click(screen.getByTestId('patch-tab-rings'));
    fireEvent.click(await deleteItem('ring-1'));
    fireEvent.click(await screen.findByTestId('confirm-delete-ring'));
    await waitFor(() => expect(screen.queryByTestId('update-rings-table-row-ring-1')).toBeNull());
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    await screen.findAllByText('Gamma Update');
    tick('Gamma Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/Declined for the partner as a whole/);
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(declines()).toEqual([['p-c', {}]]));
  });

  it('never shows the partner text while a ring id is sent, also when the ring has no known name', () => {
    const onConfirm = vi.fn();
    render(
      <PatchBulkDeclineDialog
        count={1} titles={['Alpha Update']} lost={0} approvedCount={0} ring={{ id: 'ring-9', name: null }} isLoading={false} onClose={() => {}} onConfirm={onConfirm}
      />,
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(/Declined in the ring/);
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/partner as a whole/);
    fireEvent.click(screen.getByTestId('confirm-bulk-decline'));
    expect(onConfirm).toHaveBeenCalledWith({ ringId: 'ring-9' });
  });

  it('sends nothing more and shows no failure once the session has ended', async () => {
    serve(() => Promise.reject(Object.assign(new Error('expired'), { name: 'AuthSessionExpiredError' })));
    await open();
    tick('Alpha Update');
    tick('Beta Update');
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));
    await waitFor(() => expect(screen.queryByTestId('confirm-bulk-decline')).toBeNull());
    expect(declines()).toHaveLength(1);
    expect(screen.queryByText(/Failed:/)).toBeNull();
  });

  const lost = () => Promise.reject(new Error('offline'));
  const MANY = ['p-1', 'p-2', 'p-3', 'p-4', 'p-5', 'p-6'].map((id) => row(id, `Update ${id}`, 'pending'));
  async function declineMany(decline: Decline) {
    serve(decline, MANY);
    render(<PatchesPage />);
    await screen.findAllByText('Update p-1');
    fireEvent.click(desktop().getByRole('button', { name: 'Select all patches' }));
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));
  }

  it.each<[string, () => Response | Promise<Response>]>([
    ['lost requests', lost],
    ['a gateway that answers 502', () => json({}, 502)],
    ['a gateway that answers 503', () => json({}, 503)],
    ['a gateway that answers 504', () => json({}, 504)],
    ['a gateway that answers 524', () => json({}, 524)],
  ])('stops after three requests in a row without an answer (%s), and counts the ones that were not sent', async (_name, noAnswer) => {
    await declineMany((id) => (id === 'p-1' ? json({ id, status: 'declined' }) : noAnswer()));
    expect(await screen.findByText(/^Declined: 1\. Failed: 0\. No answer, so not known: 3 \(Update p-2, Update p-3, Update p-4\)\. Not sent: 2\. Stopped because.* 5 patches are still selected\.$/)).toBeInTheDocument();
    expect(declines().map(([id]) => id)).toEqual(['p-1', 'p-2', 'p-3', 'p-4']);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('does not stop for refusals, nor for lost requests that are not in a row', async () => {
    await declineMany((id) => (id === 'p-3' ? json({}, 500) : id === 'p-6' ? json({ error: 'No' }, 403) : lost()));
    expect(await screen.findByText('Declined: 0. Failed: 2 (Update p-3, Update p-6). No answer, so not known: 4 (Update p-1, Update p-2, Update p-4 and 1 more). No. 6 patches are still selected.')).toBeInTheDocument();
    expect(declines()).toHaveLength(6);
  });

  it('says that a bulk decline worked, and how many were declined', async () => {
    await declineMany((id) => json({ id, status: 'declined' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '6 patches declined' }));
  });
});

describe('Approve for ticked patches', () => {
  const approvals = () => fetchMock.mock.calls
    .filter(([url]) => url === '/patches/bulk-approve')
    .map(([, init]) => JSON.parse(String(init?.body)));
  const APPROVABLE = [row('p-c', 'Gamma Update', 'pending'), row('p-d', 'Delta Update', 'pending')];
  async function askApproval(approve: () => Response) {
    serve(undefined, APPROVABLE, approve);
    render(<PatchesPage />);
    await screen.findAllByText('Gamma Update');
    tick('Gamma Update');
    tick('Delta Update');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    return screen.findByRole('dialog');
  }

  it('asks first, with the number and for whom it counts, and then says that it worked', async () => {
    const dialog = await askApproval(() => json({ approved: ['p-c', 'p-d'], failed: [] }));
    expect(dialog).toHaveTextContent('Approve 2 patches?');
    expect(dialog).toHaveTextContent('all organizations under your partner');
    // The newest decision wins: rings that declined the patch before install it as well.
    expect(dialog).toHaveTextContent('It also replaces an earlier decline in a single ring.');
    expect(approvals()).toEqual([]);
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '2 patches approved' }));
    expect(approvals()).toEqual([{ patchIds: ['p-c', 'p-d'] }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('names the ring when one is selected', async () => {
    serve(undefined, APPROVABLE, () => json({ approved: ['p-c'], failed: [] }));
    render(<PatchesPage />);
    await screen.findAllByText('Gamma Update');
    fireEvent.change(await screen.findByRole('combobox', { name: /ring/i }), { target: { value: 'ring-1' } });
    await waitFor(() => expect(listsRead(fetchMock)).toContain('/update-rings/ring-1/patches?view=catalog'));
    await screen.findAllByText('Gamma Update');
    tick('Gamma Update');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Approve 1 patch?');
    expect(dialog).toHaveTextContent(/ring Pilot/);
    expect(dialog).toHaveTextContent('It also allows installing by hand on every device under your partner, even where another ring declined the patch.');
    expect(dialog).not.toHaveTextContent(/all organizations under your partner/);
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(approvals()).toEqual([{ patchIds: ['p-c'], ringId: 'ring-1' }]));
  });

  it('sends nothing when it is cancelled, and keeps the ticks', async () => {
    const dialog = await askApproval(() => json({ approved: [], failed: [] }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(approvals()).toEqual([]);
    expect(screen.getByTestId('patch-bulk-approve')).toBeInTheDocument();
  });

  it('counts only what the server approved, next to what failed', async () => {
    const dialog = await askApproval(() => json({ approved: ['p-c'], failed: ['p-d'] }));
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-approve'));
    // One message, and the refused one is still ticked.
    expect(await screen.findByText('1 patch approved. Failed to approve 1 patch (Delta Update). 1 patch is still selected.')).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('does not call it a failure when a gateway answers in place of the server', async () => {
    const dialog = await askApproval(() => json({}, 504));
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-approve'));
    expect(await screen.findByText(/Approval status unknown/)).toBeInTheDocument();
    // It may have been done: the rows are read again.
    await waitFor(() => expect(listsRead(fetchMock)).toHaveLength(2));
    expect(screen.getByText(/Approval status unknown/)).toBeInTheDocument();
  });

  it('claims no success when the server names no patch', async () => {
    const dialog = await askApproval(() => json({ approved: [], failed: [] }));
    fireEvent.click(within(dialog).getByTestId('confirm-bulk-approve'));
    expect(await screen.findByText(/Approval status unknown/)).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('keeps what an earlier part of a large approval did when a later part gets no answer', async () => {
    const many = Array.from({ length: 201 }, (_, i) => row(`p-${i}`, `Update ${i}`, 'pending'));
    let call = 0;
    serve(undefined, many, () => {
      call += 1;
      if (call === 2) throw new Error('offline');
      return json({ approved: many.slice(0, 200).map((patch) => patch.id), failed: [] });
    });
    render(<PatchesPage />);
    await screen.findAllByText('Update 0');
    fireEvent.click(desktop().getByRole('button', { name: 'Select all patches' }));
    fireEvent.click(await screen.findByTestId('patch-select-all-matching'));
    await screen.findByText('201 selected');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    expect(await screen.findByText(/^200 patches approved\. Approval status unknown.* 1 patch is still selected\.$/)).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });
});
