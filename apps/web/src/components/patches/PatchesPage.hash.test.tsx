import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import './wideTabsTestKit';
import '@/lib/i18n';

// #9791 C: the Patches page reads its tab through the shared hash grammar
// (parseHashGrammar), and the compliance status filter lives in the hash:
// `#compliance&status=…` ≡ `#status=…`. Legacy tab hashes keep resolving (RF4).

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
// PatchComplianceDeviceList.test.tsx covers what the list makes of a status link.
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => <div data-testid="compliance-tab" /> }));
// The Vendor updates tab's shared list, as a stub: VendorUpdatesView.test.tsx covers it.
// The list is a stub; its hash helpers are real (the Vendor updates tab reads the list's class from the hash).
vi.mock('../devices/DevicesPage', () => ({
  HostedDeviceList: (props: { list: { testId?: string } }) => <div data-testid={props.list.testId} />,
}));
vi.mock('../devices/list/DeviceListView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/list/DeviceListView')>()),
  DeviceListView: (props: { testId?: string }) => <div data-testid={props.testId} />,
}));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }) }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [{ id: 'org-1', name: 'Acme Corp' }] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

// Whether a released agent reports patch outcomes; the real value is still false.
const outcomes = vi.hoisted(() => ({ released: false }));
vi.mock('@breeze/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared')>()),
  patchOutcomesReleased: () => outcomes.released,
}));

import PatchesPage from './PatchesPage';
import { editButton } from './ringListTestKit';
import { listsRead, withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { useFeaturesStore } from '../../stores/featuresStore';
import { decodeListFilter } from '../shared/list/useListHashState';

const fetchMock = withCatalog(vi.mocked(fetchWithAuth));
const json = (payload: unknown, ok = true, status = ok ? 200 : 500) =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const activeTabText = () =>
  screen.getAllByRole('tab').find((b) => b.getAttribute('aria-selected') === 'true')?.textContent ?? '';

describe('PatchesPage hash grammar (#9791 C)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    outcomes.released = false;
    useFeaturesStore.setState({
      loaded: false,
      configOk: false,
      features: { ...useFeaturesStore.getState().features, vendorUpdates: false },
    });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/config') return json({ features: { vendorUpdates: false } });
      if (url === '/update-rings') return json({ data: [] });
      if (url.startsWith('/patches?')) return json({ data: [] });
      if (url.startsWith('/patches/compliance')) {
        return json({ data: { totalDevices: 0, compliantDevices: 0, devicesNeedingPatches: [], devices: [] } });
      }
      if (url.startsWith('/patches/jobs')) return json({ data: [] });
      return json({ data: [] });
    });
  });

  it.each([
    ['#compliance&status=failed'],
    ['#status=failed'],
    ['#compliance&status=critical'],
    ['#compliance&status=compliant'],
    ['#compliance&status=needs-patches'],
  ])('%s opens the compliance tab and stays in the address', async (hash) => {
    window.history.replaceState({}, '', `/patches${hash}`);
    render(<PatchesPage />);
    expect(await screen.findByTestId('compliance-tab')).toBeInTheDocument();
    expect(activeTabText()).toMatch(/compliance/i);
    // the page never rewrites a status deep link away
    expect(window.location.hash).toBe(hash);
  });

  it.each([
    ['held-versions', 'held.q=acme&held.sort=version.desc'],
    ['missing-apps', 'missing.q=acme'],
    ['rings', 'rings.q=pilot&rings.sort=name.desc&rings.page=2'],
    ['jobs', 'jobs.page=2&jobs.size=25'],
    ['patches', 'patches.q=acme&patches.page=2'],
    ['compliance', 'devices.sort=hostname.desc'],
  ])('a click on the open tab %s leaves its list and the address as they are', async (tab, list) => {
    window.history.replaceState({}, '', `/patches#${tab}&${list}`);
    render(<PatchesPage />);
    const open = await screen.findByTestId(`patch-tab-${tab}`);
    await waitFor(() => expect(open).toHaveAttribute('aria-selected', 'true'));
    await act(async () => {});
    const before = window.location.hash;
    for (const key of list.split('&')) expect(before).toContain(key.split('=')[0]);
    fireEvent.click(open);
    await act(async () => {});
    expect(window.location.hash).toBe(before);
  });

  it('an empty hash is the compliance tab', async () => {
    window.history.replaceState({}, '', '/patches');
    render(<PatchesPage />);
    expect(await screen.findByTestId('compliance-tab')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
  });

  it.each([
    ['#patches', /^patches$/i],
    ['#rings', /rings/i],
    ['#jobs', /jobs/i],
  ])('legacy %s still selects its tab (RF4)', async (hash, label) => {
    window.history.replaceState({}, '', `/patches${hash}`);
    render(<PatchesPage />);
    await waitFor(() => expect(activeTabText().trim()).toMatch(label));
    expect(screen.queryByTestId('compliance-tab')).toBeNull();
  });

  it('#missing-apps selects the Missing apps tab and mounts its device list (#14132)', async () => {
    window.history.replaceState({}, '', '/patches#missing-apps');
    render(<PatchesPage />);
    await waitFor(() => expect(activeTabText().trim()).toMatch(/missing apps/i));
    await screen.findByTestId('missing-apps-list');
    expect(window.location.hash).toBe('#missing-apps');
  });

  // No released agent reports an app that is missing after an update, so the list is always empty.
  it('does not list Missing apps while no agent reports them', async () => {
    window.history.replaceState({}, '', '/patches');
    render(<PatchesPage />);
    await screen.findByTestId('compliance-tab');
    expect(screen.getByTestId('patch-tab-jobs')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-tab-missing-apps')).toBeNull();
  });

  it('takes Missing apps out of the tabs again when its address is left', async () => {
    window.history.replaceState({}, '', '/patches#missing-apps');
    render(<PatchesPage />);
    await screen.findByTestId('missing-apps-list');
    fireEvent.click(screen.getByTestId('patch-tab-jobs'));
    await waitFor(() => expect(screen.queryByTestId('patch-tab-missing-apps')).toBeNull());
    expect(window.location.hash).toMatch(/^#jobs(&jobs\.size=50)?$/);
  });

  it('lists Missing apps after Jobs once agents report them', async () => {
    outcomes.released = true;
    window.history.replaceState({}, '', '/patches');
    render(<PatchesPage />);
    await screen.findByTestId('compliance-tab');
    const ids = screen.getAllByTestId(/^patch-tab-/).map((tab) => tab.dataset.testid);
    expect(ids.indexOf('patch-tab-missing-apps')).toBe(ids.indexOf('patch-tab-jobs') + 1);
  });

  it('#held-versions selects the Held versions tab, after Patches (#14134)', async () => {
    window.history.replaceState({}, '', '/patches#held-versions');
    render(<PatchesPage />);
    await waitFor(() => expect(activeTabText().trim()).toMatch(/held versions/i));
    await screen.findByTestId('held-versions-tab');
    expect(window.location.hash).toBe('#held-versions');
    const labels = screen.getAllByRole('tab').map((b) => b.textContent?.trim());
    expect(labels.indexOf('Held versions')).toBe(labels.indexOf('Patches') + 1);
  });

  // #10083: a header org switch re-renders the page in place. The page keeps
  // its tab and status filter (org-agnostic) and drops a selected patch id.
  it('offers its tab and status filter to an org switch, and withdraws on unmount (#10083)', async () => {
    window.history.replaceState({}, '', '/patches#compliance&status=critical');
    const { unmount } = render(<PatchesPage />);
    await screen.findByTestId('compliance-tab');
    expect(orgSwitchKeptHash()).toBe('compliance&status=critical');

    // Asked at switch time: follows the URL the user has moved to since mount.
    window.history.replaceState({}, '', '/patches#rings');
    expect(orgSwitchKeptHash()).toBe('rings');

    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('offers the patches tab, not the patch a details drawer selected (#10083)', async () => {
    window.history.replaceState({}, '', '/patches#patches/abc-123');
    render(<PatchesPage />);
    await waitFor(() => expect(activeTabText().trim()).toMatch(/^patches$/i));
    expect(orgSwitchKeptHash()).toBe('patches');
  });

  describe('the Vendor updates tab (#11074)', () => {
    const fleetCalls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/oem-updates/fleet'));
    const listFilter = () => {
      const raw = new URLSearchParams(window.location.hash.slice(1)).get('vendor.filters');
      return raw ? decodeListFilter(raw) : null;
    };
    const overdue = { operator: 'AND', conditions: [{ field: 'oemUpdate.state', operator: 'equals', value: 'overdue' }] };

    beforeEach(() => {
      const compliance = fetchMock.getMockImplementation();
      fetchMock.mockImplementation(async (input, init) => (String(input) === '/config'
        ? json({ features: { vendorUpdates: true } })
        : String(input).startsWith('/oem-updates/fleet')
        ? json({
            counts: { up_to_date: 0, overdue: 0, failing: 0, not_supported: 0, not_managed: 2, waiting_for_reboot: 0, reboot_overdue: 0 },
            total: 0,
            devices: [],
          })
        : compliance!(input, init)));
    });

    it('#vendor-updates selects the tab and loads the fleet', async () => {
      window.history.replaceState({}, '', '/patches#vendor-updates');
      render(<PatchesPage />);
      await waitFor(() => expect(activeTabText().trim()).toMatch(/vendor updates/i));
      await waitFor(() => expect(fleetCalls().length).toBeGreaterThan(0));
      expect(screen.queryByTestId('compliance-tab')).toBeNull();
      expect(window.location.hash).toBe('#vendor-updates');
    });

    it('a deep link keeps its filter, as the list’s own', async () => {
      window.history.replaceState({}, '', '/patches#vendor-updates&state=overdue');
      render(<PatchesPage />);
      await screen.findByTestId('vendor-updates-list');
      await waitFor(() => expect(fleetCalls().length).toBeGreaterThan(0));
      expect(listFilter()).toEqual(overdue);
      expect(window.location.hash).toMatch(/^#vendor-updates&vendor\.filters=/);
    });

    it('offers the tab and its filter to an org switch', async () => {
      window.history.replaceState({}, '', '/patches#vendor-updates&state=failing');
      render(<PatchesPage />);
      await screen.findByTestId('vendor-updates-list');
      const kept = orgSwitchKeptHash();
      expect(kept).toMatch(/^vendor-updates&vendor\.filters=/);
      expect(decodeListFilter(new URLSearchParams(kept!.slice('vendor-updates&'.length)).get('vendor.filters')!)).toEqual({
        operator: 'AND', conditions: [{ field: 'oemUpdate.state', operator: 'equals', value: 'failing' }],
      });
    });

    it('a deep link survives /config still being in flight, then selects the tab (#11249)', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/config') { await gate; return json({ features: { vendorUpdates: true } }); }
        return base(input, init);
      });
      window.history.replaceState({}, '', '/patches#vendor-updates&state=overdue');
      render(<PatchesPage />);
      await screen.findByTestId('compliance-tab');
      expect(activeTabText()).toMatch(/compliance/i);
      expect(window.location.hash).toBe('#vendor-updates&state=overdue');
      expect(fleetCalls()).toEqual([]);

      release();
      await waitFor(() => expect(activeTabText().trim()).toMatch(/vendor updates/i));
      await waitFor(() => expect(fleetCalls().length).toBeGreaterThan(0));
      expect(listFilter()).toEqual(overdue);
    });

    it('does not load the fleet on the other tabs', async () => {
      window.history.replaceState({}, '', '/patches');
      render(<PatchesPage />);
      await screen.findByTestId('compliance-tab');
      expect(fleetCalls()).toEqual([]);
    });

    it('clicking the tab writes the hash', async () => {
      window.history.replaceState({}, '', '/patches');
      render(<PatchesPage />);
      await screen.findByTestId('compliance-tab');
      fireEvent.click(await screen.findByRole('tab', { name: /vendor updates/i }));
      await waitFor(() => expect(window.location.hash).toBe('#vendor-updates'));
    });
  });

  describe('the Vendor updates tab with the feature off (#11249)', () => {
    const fleetCalls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/oem-updates/fleet'));
    const tabLabels = () => screen.getAllByRole('tab').map((b) => b.textContent ?? '');

    it('renders no Vendor updates tab', async () => {
      window.history.replaceState({}, '', '/patches');
      render(<PatchesPage />);
      await screen.findByTestId('compliance-tab');
      await waitFor(() => expect(useFeaturesStore.getState().loaded).toBe(true));
      expect(tabLabels().some((l) => /vendor updates/i.test(l))).toBe(false);
      expect(tabLabels().some((l) => /jobs/i.test(l))).toBe(true);
    });

    it('#vendor-updates falls back to the default tab, with no fleet query and no error', async () => {
      window.history.replaceState({}, '', '/patches#vendor-updates&state=overdue');
      render(<PatchesPage />);
      await screen.findByTestId('compliance-tab');
      await waitFor(() => expect(useFeaturesStore.getState().loaded).toBe(true));
      expect(activeTabText()).toMatch(/compliance/i);
      expect(fleetCalls()).toEqual([]);
      expect(screen.queryByRole('alert')).toBeNull();
      // the page shows the default tab but never rewrites the URL
      expect(window.location.hash).toBe('#vendor-updates&state=overdue');
    });

    it('a failed /config also hides the tab and never reads the fleet', async () => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input) === '/config' ? json({}, false, 500) : base(input, init)));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      window.history.replaceState({}, '', '/patches#vendor-updates');
      render(<PatchesPage />);
      await screen.findByTestId('compliance-tab');
      await waitFor(() => expect(useFeaturesStore.getState().loaded).toBe(true));
      expect(tabLabels().some((l) => /vendor updates/i.test(l))).toBe(false);
      expect(fleetCalls()).toEqual([]);
      errSpy.mockRestore();
    });
  });

  it('legacy #patches/<id> still selects the patches tab (RF4)', async () => {
    window.history.replaceState({}, '', '/patches#patches/abc-123');
    render(<PatchesPage />);
    await waitFor(() => expect(activeTabText().trim()).toMatch(/^patches$/i));
  });
});

describe('an open patch job in the address (#14905)', () => {
  const JOB = '33333333-3333-4333-8333-333333333333';
  beforeEach(() => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === `/patches/jobs/${JOB}`) return json({ data: { id: JOB, name: 'Friday rollout', status: 'completed', results: [] } });
      if (url.startsWith('/patches/jobs')) return json({ data: [{ id: JOB, name: 'Friday rollout', status: 'completed' }], pagination: { total: 30 } });
      return json({ data: [] });
    });
  });

  it('opening a job writes its link, and closing it takes the link away and keeps the page of the list', async () => {
    window.history.replaceState({}, '', '/patches#jobs&jobs.page=2');
    render(<PatchesPage />);
    fireEvent.click(within(await screen.findByTestId('patch-jobs-table')).getByRole('link', { name: 'Friday rollout' }));
    expect(await screen.findByTestId('patch-job-detail-drawer')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#jobs&jobs.page=2&jobs.size=25&job=${JOB}`);

    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    await waitFor(() => expect(screen.queryByTestId('patch-job-detail-drawer')).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#jobs&jobs.page=2&jobs.size=25');
  });

  it('a patch in the job opens its details, and Back returns to the job with its search', async () => {
    const PATCH = '44444444-4444-4444-8444-444444444444';
    fetchMock.mockImplementation(async (input) => (String(input) === `/patches/jobs/${JOB}`
      ? json({ data: { id: JOB, name: 'Friday rollout', status: 'completed', results: [{ id: 'r1', deviceId: 'd1', deviceHostname: 'HOST-1', patchId: PATCH, patchTitle: 'Update 1', status: 'failed' }] } })
      : json({ data: [] })));
    window.history.replaceState({ index: 1 }, '', `/patches#jobs&job=${JOB}&job.q=host`);
    render(<PatchesPage />);
    fireEvent.click(within(await screen.findByTestId('patch-job-detail-results-table')).getByRole('link', { name: 'Update 1' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === `/patches/${PATCH}`)).toBe(true));
    expect(screen.queryByTestId('patch-job-detail-drawer')).not.toBeInTheDocument();

    window.history.back();
    expect(await screen.findByTestId('patch-job-detail-drawer')).toBeInTheDocument();
    expect(window.location.hash).toContain('job.q=host');
    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    await waitFor(() => expect(window.location.hash).not.toContain('job.'));
  });

  it('a patch of the job that is not in the catalog says so and leads back to the job', async () => {
    const PATCH = '44444444-4444-4444-8444-444444444444';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === `/patches/jobs/${JOB}`) return json({ data: { id: JOB, name: 'Friday rollout', status: 'completed', results: [{ id: 'r1', deviceId: 'd1', deviceHostname: 'HOST-1', patchId: PATCH, patchTitle: 'Update 1', status: 'failed' }] } });
      if (url === `/patches/${PATCH}`) return { ...json({}), ok: false, status: 404 } as Response;
      return json({ data: [] });
    });
    window.history.replaceState({ index: 1 }, '', `/patches#jobs&job=${JOB}`);
    render(<PatchesPage />);
    fireEvent.click(within(await screen.findByTestId('patch-job-detail-results-table')).getByRole('link', { name: 'Update 1' }));
    const missing = await screen.findByTestId('patch-details-not-found');
    expect(missing).toHaveTextContent('This patch is not in your catalog');
    fireEvent.click(within(missing).getByRole('link', { name: 'Back to the patch job' }));
    expect(await screen.findByTestId('patch-job-detail-drawer')).toBeInTheDocument();
    expect(window.location.hash).toContain(`job=${JOB}`);
    expect(window.location.hash).not.toContain('from-job');
  });

  it.each([`#jobs&job=${JOB}`, `#job=${JOB}`])('the link %s opens the job, and Back to the list closes it', async (hash) => {
    window.history.replaceState({ index: 1 }, '', '/patches#jobs');
    window.history.pushState({ index: 2 }, '', `/patches${hash}`);
    render(<PatchesPage />);
    expect(await screen.findByRole('dialog', { name: 'Friday rollout' })).toBeInTheDocument();
    window.history.back();
    await waitFor(() => expect(window.location.hash).toMatch(/^#jobs(&jobs\.size=50)?$/));
    await waitFor(() => expect(screen.queryByTestId('patch-job-detail-drawer')).not.toBeInTheDocument());
  });

  it('Back closes a job that was opened from the list', async () => {
    window.history.replaceState({ index: 1 }, '', '/patches#jobs&jobs.page=2');
    render(<PatchesPage />);
    fireEvent.click(within(await screen.findByTestId('patch-jobs-table')).getByRole('link', { name: 'Friday rollout' }));
    await screen.findByTestId('patch-job-detail-drawer');
    window.history.back();
    await waitFor(() => expect(screen.queryByTestId('patch-job-detail-drawer')).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#jobs&jobs.page=2&jobs.size=25');
  });
});

describe('the chosen ring on the way through a job or the ring editor (#14905)', () => {
  const RING = '11111111-1111-4111-8111-111111111111';
  const JOB = '33333333-3333-4333-8333-333333333333';
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 50)); });
  const catalogReads = () => listsRead(fetchMock);
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [{ id: RING, name: 'Pilot', enabled: true, ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 }] });
      if (url === `/patches/jobs/${JOB}`) return json({ data: { id: JOB, name: 'Friday rollout', status: 'completed', results: [] } });
      if (url.startsWith('/patches/jobs')) return json({ data: [{ id: JOB, name: 'Friday rollout', status: 'completed' }], pagination: { total: 1 } });
      return json({ data: [] });
    });
    window.history.replaceState({ index: 1 }, '', `/patches#ring=${RING}`);
  });

  it.each([
    ['a job that is opened and closed', async () => {
      fireEvent.click(screen.getByTestId('patch-tab-jobs'));
      fireEvent.click(within(await screen.findByTestId('patch-jobs-table')).getByRole('link', { name: 'Friday rollout' }));
      await settle();
      fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    }],
    ['a job that is left by Back', async () => {
      fireEvent.click(screen.getByTestId('patch-tab-jobs'));
      fireEvent.click(within(await screen.findByTestId('patch-jobs-table')).getByRole('link', { name: 'Friday rollout' }));
      await settle();
      window.history.back();
    }],
    ['the ring editor and Cancel', async () => {
      fireEvent.click(screen.getByTestId('patch-tab-rings'));
      fireEvent.click(await editButton(RING));
      await settle();
      fireEvent.click(await screen.findByRole('button', { name: /^cancel$/i }));
    }],
  ])('is kept by %s, and Compliance reads no patches', async (_name, detour) => {
    render(<PatchesPage />);
    await screen.findByTestId('compliance-tab');
    await settle();
    await detour();
    await settle();
    fireEvent.click(await screen.findByTestId('patch-tab-compliance'));
    await screen.findByTestId('compliance-tab');
    expect(window.location.hash).toBe(`#ring=${RING}`);
    expect(catalogReads()).toEqual([]);
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    await waitFor(() => expect(catalogReads()).toEqual([`/update-rings/${RING}/patches?view=catalog`]));
  });

  it('is given up on the way to an address of the Compliance tab that names none', async () => {
    render(<PatchesPage />);
    await screen.findByTestId('compliance-tab');
    await settle();
    await act(async () => { window.location.hash = '#compliance'; });
    await settle();
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    await waitFor(() => expect(catalogReads()).toEqual(['/patches?view=catalog']));
  });
});
