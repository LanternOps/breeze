import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import './wideTabsTestKit';
import '@/lib/i18n';

// #13079: the ring list counts the patches a ring holds forever, and the count
// opens those patches; the filter lives in the hash (`#patches&held=<ring id>`).
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }) }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

import PatchesPage from './PatchesPage';
import { editButton, ringRow } from './ringListTestKit';
import { listsRead, withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = withCatalog(vi.mocked(fetchWithAuth));
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const RING = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ring = (id: string, name: string) => ({
  id, name, description: null, enabled: true, ringOrder: 1, deferralDays: 7, deadlineDays: null, gracePeriodHours: 4,
  autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7 }, categoryRules: [], appRules: [],
});
const undated = { id: 'patch-1', title: 'Undated update', source: 'microsoft', severity: 'critical', approvalStatus: 'pending' };

let heldAnswer: () => Response;
const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));
const ringPatchCalls = () => listsRead(fetchMock).filter((u) => u.startsWith('/update-rings/'));
const heldCalls = () => urls().filter((u) => u === '/update-rings/held-indefinitely');
const heldLink = async () => within(await ringRow(RING)).findByTestId(`ring-held-indefinitely-${RING}`);

describe('PatchesPage indefinitely held patches (#13079)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    heldAnswer = () => json({ data: [{ ringId: RING, patchCount: 3, deviceCount: 2 }, { ringId: OTHER, patchCount: 0, deviceCount: 0 }] });
    window.history.replaceState({}, '', '/patches#rings');
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [ring(RING, 'Broad'), ring(OTHER, 'Pilot')] });
      if (url === '/update-rings/held-indefinitely') return heldAnswer();
      if (url.endsWith('/held-indefinitely/preview')) return json({ data: { patchCount: 6, deviceCount: 5 } });
      if (url.includes('/patches?')) return json({ data: [undated] });
      return json({ data: [] });
    });
  });

  it('opens the counted patches from the count, and removing the chip ends the filter', async () => {
    render(<PatchesPage />);
    fireEvent.click(await heldLink());

    expect(await screen.findByTestId('patches-held-notice')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#patches&held=${RING}`);
    await waitFor(() => expect(ringPatchCalls().at(-1)).toBe(`/update-rings/${RING}/patches?view=catalog&held=indefinitely`));

    fireEvent.click(within(screen.getByTestId('patches-held-chip')).getByRole('button'));
    await waitFor(() => expect(ringPatchCalls().at(-1)).toBe(`/update-rings/${RING}/patches?view=catalog`));
    expect(screen.queryByTestId('patches-held-notice')).not.toBeInTheDocument();
    // The ring stays chosen, and stays in the address.
    expect(window.location.hash).toBe(`#patches&ring=${RING}`);
  });

  it('keeps the chosen ring and the search text in the address, and reads both on a reload', async () => {
    window.history.replaceState({}, '', '/patches#patches');
    const first = render(<PatchesPage />);
    await screen.findByRole('option', { name: /Pilot/ });
    fireEvent.change(screen.getByLabelText('Update Ring:'), { target: { value: OTHER } });
    const box = await screen.findByTestId('patches-filter-bar-search');
    fireEvent.change(box, { target: { value: 'edge, beta' } });
    fireEvent.blur(box);
    expect(window.location.hash).toBe(`#patches&ring=${OTHER}&patches.q=edge%2C%20beta`);

    first.unmount();
    fetchMock.mockClear();
    render(<PatchesPage />);
    await waitFor(() => expect(ringPatchCalls().at(-1)).toBe(`/update-rings/${OTHER}/patches?view=catalog`));
    expect(await screen.findByTestId('patches-filter-bar-search')).toHaveValue('edge, beta');
    expect(screen.getByLabelText('Update Ring:')).toHaveValue(OTHER);
  });

  it('the ring goes with the user to Compliance and back; All Rings leaves the address clean', async () => {
    window.history.replaceState({}, '', `/patches#patches&ring=${OTHER}`);
    render(<PatchesPage />);
    await waitFor(() => expect(screen.getByLabelText('Update Ring:')).toHaveValue(OTHER));
    fireEvent.click(screen.getByTestId('patch-tab-compliance'));
    expect(window.location.hash).toBe(`#ring=${OTHER}`);
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    expect(window.location.hash).toBe(`#patches&ring=${OTHER}`);
    fireEvent.change(screen.getByLabelText('Update Ring:'), { target: { value: '' } });
    expect(window.location.hash).toBe('#patches');
  });

  it('shows the Devices column in the list of one ring too', async () => {
    window.history.replaceState({}, '', `/patches#patches&ring=${OTHER}`);
    render(<PatchesPage />);
    await waitFor(() => expect(ringPatchCalls()).not.toHaveLength(0));
    expect(await screen.findByRole('columnheader', { name: 'Devices' })).toBeInTheDocument();
  });

  it('opens from a link, and the details drawer keeps the filter', async () => {
    window.history.replaceState({}, '', `/patches#patches/patch-1&held=${RING}`);
    render(<PatchesPage />);

    await waitFor(() => expect(ringPatchCalls().at(-1)).toContain('held=indefinitely'));
    const drawer = await screen.findByRole('dialog');
    fireEvent.keyDown(drawer, { key: 'Escape' });
    await waitFor(() => expect(window.location.hash).toBe(`#patches&held=${RING}`));
    expect(screen.getByTestId('patches-held-notice')).toBeInTheDocument();
  });

  it('does not leave the held patches on screen as all patches of the ring when those cannot be read', async () => {
    window.history.replaceState({}, '', `/patches#patches&held=${RING}`);
    render(<PatchesPage />);
    await screen.findAllByText('Undated update');

    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).endsWith('/patches?view=catalog') ? json({}, false) : answer(input, init));
    fireEvent.click(within(screen.getByTestId('patches-held-chip')).getByRole('button'));
    await waitFor(() => expect(ringPatchCalls().at(-1)).toBe(`/update-rings/${RING}/patches?view=catalog`));
    await waitFor(() => expect(screen.queryByText('Undated update')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
  });

  it('ends the filter when the tab is left, and reads the counts again on return', async () => {
    render(<PatchesPage />);
    fireEvent.click(await heldLink());
    await screen.findByTestId('patches-held-notice');
    expect(heldCalls()).toHaveLength(1);

    fireEvent.click(screen.getByTestId('patch-tab-rings'));
    await waitFor(() => expect(heldCalls()).toHaveLength(2));
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    await waitFor(() => expect(ringPatchCalls().at(-1)).toBe(`/update-rings/${RING}/patches?view=catalog`));
    expect(screen.queryByTestId('patches-held-notice')).not.toBeInTheDocument();
  });

  it('does not read the counts on the other tabs', async () => {
    window.history.replaceState({}, '', '/patches#patches');
    render(<PatchesPage />);
    await screen.findAllByText('Undated update');
    expect(heldCalls()).toEqual([]);
  });

  it('keeps the rings usable when the counts cannot be read', async () => {
    heldAnswer = () => json({ error: 'nope' }, false);
    render(<PatchesPage />);
    expect(await ringRow(RING)).toHaveTextContent('Broad');
    expect(await screen.findByTestId('update-rings-held-failed')).toBeInTheDocument();
    expect(screen.queryByTestId(`ring-held-indefinitely-${RING}`)).not.toBeInTheDocument();
  });

  it('warns in the editor of a saved ring, and asks nothing for a new ring', async () => {
    render(<PatchesPage />);
    fireEvent.click(await editButton(RING));
    expect(await screen.findByTestId('ring-held-indefinitely-warning')).toHaveTextContent('6');
    const call = fetchMock.mock.calls.find((c) => String(c[0]) === `/update-rings/${RING}/held-indefinitely/preview`);
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ deferralDays: 7, autoApprove: { enabled: true, deferralDays: 7 } });

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fetchMock.mockClear();
    fireEvent.click(screen.getByTestId('patch-new-ring'));
    fireEvent.click(await screen.findByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-critical'));
    fireEvent.change(screen.getByTestId('ring-auto-approve-deferral'), { target: { value: '7' } });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(urls().filter((u) => u.includes('preview'))).toEqual([]);
  });
});
