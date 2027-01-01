import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const authState = vi.hoisted(() => ({
  user: { permissions: [] as Array<{ resource: string; action: string }> },
}));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { decodeListFilter, parseListHash, writeListHash } from '../../shared/list/useListHashState';
import { readDrawerHash, SOFTWARE_APP_DEVICES_HASH_PREFIX } from '../softwareDeviceList';
import SoftwareRemovalDialog, { type SoftwareRemovalDialogProps } from './SoftwareRemovalDialog';

import { CODE_A, CODE_B, listOffRefusal, managedRefusal, requiredRefusal, takeoverQuestion, vendorsQuestion, wouldArmAllowlist, wouldArmBlocklist } from '../titles/listAnswers.fixture';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const dev = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function org(orgId: string, orgName: string, ids: string[], over: Record<string, unknown> = {}) {
  return {
    orgId,
    orgName,
    deviceIds: ids,
    versionsByDevice: Object.fromEntries(ids.map((id) => [id, ['1.0']])),
    totalDevices: ids.length,
    capped: false,
    offlineCount: 0,
    samples: ids.slice(0, 10).map((id, i) => ({ deviceId: id, hostname: `${orgName}-host-${i + 1}` })),
    skipped: {},
    ...over,
  };
}

function preview(orgs: ReturnType<typeof org>[], over: Record<string, unknown> = {}) {
  const totalDevices = orgs.reduce((n, o) => n + o.totalDevices, 0);
  return { orgs, totalDevices, capped: false, ...over };
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => dev(from + i));

function renderDialog(props: Partial<SoftwareRemovalDialogProps> = {}) {
  const onClose = vi.fn();
  const onQueued = vi.fn();
  render(
    <SoftwareRemovalDialog
      open
      title={{ name: 'Zoom', vendor: 'Zoom Video' }}
      orgId={ORG_A}
      onClose={onClose}
      onQueued={onQueued}
      {...props}
    />,
  );
  return { onClose, onQueued };
}

const removeCalls = () =>
  fetchMock.mock.calls.filter(([url]) => url === '/software-inventory/remove');
const confirm = () => screen.getByTestId('software-removal-confirm');
// ConfirmDialog keeps a blocked confirm focusable: it is aria-disabled, not disabled.
const isBlocked = () => confirm().getAttribute('aria-disabled') === 'true';
const dialogText = () => screen.getByTestId('software-removal-dialog').textContent ?? '';

describe('SoftwareRemovalDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.user.permissions = [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }];
    window.history.replaceState(null, '', '/software#inventory&app=Zoom&vendor=Zoom%20Video');
  });

  it('shows title, vendor, one line per organization', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2)), org(ORG_B, 'Globex', range(10, 3))])));
    renderDialog({ orgId: null });
    const body = await screen.findByTestId('software-removal-preview');
    expect(screen.getByText(/Remove "Zoom" from devices\?/)).toBeInTheDocument();
    expect(body.textContent).toContain('by Zoom Video');
    const lines = within(body).getAllByTestId(/^software-removal-org-/);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.textContent).toContain('Acme');
    expect(lines[0]!.textContent).toContain('2');
    expect(lines[1]!.textContent).toContain('Globex');
    expect(lines[1]!.textContent).toContain('3');
  });

  it('says how many waiting automatic uninstalls the removal replaces, over every organization (#14841)', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 3), { replacesWaiting: 2 }), org(ORG_B, 'Globex', range(10, 3), { replacesWaiting: 1 }),
    ])));
    renderDialog({ orgId: null });
    expect(await screen.findByTestId('software-removal-replaces-waiting')).toHaveTextContent(
      'On 3 devices an automatic uninstall is waiting for a maintenance window to end. This removal replaces it and does not wait.',
    );
  });

  it('says nothing about waiting uninstalls when there is none (#14841)', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 3), { replacesWaiting: 0 })])));
    renderDialog();
    await screen.findByTestId('software-removal-preview');
    expect(screen.queryByTestId('software-removal-replaces-waiting')).toBeNull();
  });

  it('organization lines use real plurals', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 1)), org(ORG_B, 'Globex', range(10, 12))])));
    renderDialog({ orgId: null });
    await screen.findByTestId('software-removal-preview');
    expect(screen.getByTestId(`software-removal-org-${ORG_A}`).textContent).toMatch(/Acme\s*1 device$/);
    expect(screen.getByTestId(`software-removal-org-${ORG_B}`).textContent).toMatch(/Globex\s*12 devices$/);
    expect(dialogText()).not.toContain('(s)');
  });

  it('the "and N more" line stays outside the scrolling sample list', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 12))])));
    renderDialog();
    const more = await screen.findByTestId('software-removal-more');
    expect(more).toHaveTextContent('and 2 more devices');
    expect(more.closest('ul')).toBeNull();
  });

  it('a sample list cut by its height fades at the cut until it is scrolled to the end (#14796)', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(180);
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(128);
    try {
      fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 12))])));
      renderDialog();
      const samples = await screen.findByTestId('software-removal-samples');
      expect(screen.getByTestId('software-removal-samples-fade')).toBeInTheDocument();
      samples.scrollTop = 52;
      fireEvent.scroll(samples);
      expect(screen.queryByTestId('software-removal-samples-fade')).toBeNull();
    } finally {
      height.mockRestore();
      client.mockRestore();
    }
  });

  it('a sample list that fits has no fade', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2))])));
    renderDialog();
    await screen.findByTestId('software-removal-samples');
    expect(screen.queryByTestId('software-removal-samples-fade')).toBeNull();
  });

  it('shows count, ten samples, the offline note', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 12), { offlineCount: 2 })])));
    renderDialog();
    const body = await screen.findByTestId('software-removal-preview');
    expect(dialogText()).toMatch(/from 12 devices/);
    expect(within(body).getAllByTestId('software-removal-sample')).toHaveLength(10);
    expect(body.textContent).toContain('and 2 more devices');
    expect(screen.getByTestId('software-removal-offline').textContent).toMatch(/2 devices are offline now/);
  });

  it('lists skipped reasons with counts', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 2), { skipped: { approved: 3, already_queued: 1 } }),
    ])));
    renderDialog();
    const skipped = await screen.findByTestId('software-removal-skipped');
    expect(within(skipped).getByTestId('software-removal-skip-approved').textContent).toMatch(/Approved by a software policy.*3/);
    expect(within(skipped).getByTestId('software-removal-skip-already_queued').textContent).toMatch(/Already being removed.*1/);
  });

  it('above the cap shows total and cap', async () => {
    fetchMock.mockResolvedValueOnce(json(preview(
      [org(ORG_A, 'Acme', range(1, 500), { totalDevices: 640, capped: true })],
      { totalDevices: 640, capped: true },
    )));
    renderDialog();
    const capped = await screen.findByTestId('software-removal-capped');
    expect(capped.textContent).toContain('640');
    expect(capped.textContent).toContain('500');
  });

  it('loading, error with retry, nothing to remove', async () => {
    let answer: (r: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    renderDialog();
    expect(screen.getByTestId('software-removal-dialog').textContent).toContain('Finding the devices that have this application');
    expect(isBlocked()).toBe(true);

    answer(json({ error: 'Access to this organization denied' }, 403));
    await screen.findByTestId('software-removal-error');
    expect(screen.getByTestId('software-removal-error-message').textContent).toContain('Access to this organization denied');
    // Said once, not repeated under the message.
    expect(dialogText().split('Access to this organization denied')).toHaveLength(2);
    expect(isBlocked()).toBe(true);

    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', [])])));
    fireEvent.click(screen.getByTestId('software-removal-retry'));
    expect(await screen.findByTestId('software-removal-empty')).toHaveTextContent('No device in your scope has this application now.');
    expect(isBlocked()).toBe(true);
  });

  it("posts exactly the preview's ids", async () => {
    const ids = [...range(1, 2), ...range(20, 1)];
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', ids.slice(0, 2)), org(ORG_B, 'Globex', ids.slice(2))])));
    renderDialog({ orgId: null });
    await screen.findByTestId('software-removal-preview');
    fetchMock.mockResolvedValueOnce(json({ runs: [{ runId: 'r1', orgId: ORG_A, queued: 3, skipped: 0, failed: 0 }], dropped: 0 }));
    fireEvent.click(confirm());
    await waitFor(() => expect(removeCalls()).toHaveLength(1));
    const [, init] = removeCalls()[0]!;
    expect(init).toMatchObject({ method: 'POST', orgIdOverride: null });
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ name: 'Zoom', vendor: 'Zoom Video', deviceIds: ids });
  });

  it("confirm goes through runAction and toasts queued and waiting counts with a link to the drawer filtered to the run's devices", async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 3), { offlineCount: 1 })])));
    const { onClose, onQueued } = renderDialog();
    await screen.findByTestId('software-removal-preview');
    const result = { runs: [{ runId: 'r1', orgId: ORG_A, queued: 3, skipped: 0, failed: 0 }], dropped: 0 };
    fetchMock.mockResolvedValueOnce(json(result));
    fireEvent.click(confirm());
    await waitFor(() => expect(onQueued).toHaveBeenCalledWith(result));
    expect(onClose).toHaveBeenCalled();
    const [, init] = removeCalls()[0]!;
    expect(init).toMatchObject({ orgIdOverride: ORG_A });
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({ orgId: ORG_A });

    const toast = showToast.mock.calls.at(-1)![0] as { type: string; message: string; action: { label: string; onClick: () => void } };
    expect(toast.type).toBe('success');
    expect(toast.message).toContain('Removal queued on 3 devices');
    expect(toast.message).toContain('1 offline device waits for its next check-in');
    expect(toast.action.label).toBe('Show devices');

    window.history.replaceState(null, '', '/software#inventory');
    toast.action.onClick();
    expect(readDrawerHash(window.location.hash)).toEqual({ name: 'Zoom', vendor: 'Zoom Video' });
    const filter = parseListHash(window.location.hash, { hashPrefix: 'devices' }).filter;
    expect(filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['queued', 'running', 'failed'] }],
    });
    expect(decodeListFilter('')).toBeNull();
  });

  it('warns when some confirmed devices were not queued', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 4))])));
    renderDialog();
    await screen.findByTestId('software-removal-preview');
    fetchMock.mockResolvedValueOnce(json({ runs: [{ runId: 'r1', orgId: ORG_A, queued: 2, skipped: 1, failed: 0 }], dropped: 1 }));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const toast = showToast.mock.calls.at(-1)![0] as { type: string; message: string };
    expect(toast.type).toBe('warning');
    expect(toast.message).toContain('Removal queued on 2 devices');
    expect(toast.message).toContain('2 of the confirmed devices were not queued');
  });

  it("a protected title shows the server's message and offers no removal", async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', [], { skipped: { protected: 7 } })])));
    renderDialog({ title: { name: 'Breeze Agent', vendor: null } });
    const refused = await screen.findByTestId('software-removal-protected');
    expect(refused.textContent).toContain('The Breeze agent and Breeze Assist cannot be removed from devices');
    expect(dialogText().split('cannot be removed from devices')).toHaveLength(2);
    expect(isBlocked()).toBe(true);
    expect(confirm()).toHaveTextContent('Remove from devices');
    expect(screen.queryByTestId('software-removal-empty')).toBeNull();
  });

  it('a protected title selected in the drawer says only the refusal', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', [], { skipped: { protected: 2 } })])));
    renderDialog({ title: { name: 'Breeze Agent', vendor: null }, selection: { deviceIds: [dev(1), dev(2)], rows: [] } });
    await screen.findByTestId('software-removal-protected');
    expect(screen.queryByTestId('software-removal-not-in-run')).toBeNull();
    expect(screen.queryByTestId('software-removal-preview')).toBeNull();
  });

  it('nothing to remove still says why devices were skipped', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', [], { skipped: { approved: 4 } })])));
    renderDialog();
    // The devices have the application, so the dialog never says that none has it.
    expect(await screen.findByTestId('software-removal-empty')).toHaveTextContent('Every device with this application was skipped.');
    expect(dialogText()).not.toContain('No device in your scope');
    expect(screen.getByTestId('software-removal-skip-approved').textContent).toMatch(/4/);
    expect(screen.queryByTestId('software-removal-count')).toBeNull();
    expect(isBlocked()).toBe(true);
  });

  it('asks for the typed count at 10 devices', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 10))])));
    renderDialog();
    const input = await screen.findByTestId('software-removal-count');
    expect(isBlocked()).toBe(true);
    fireEvent.change(input, { target: { value: '9' } });
    expect(isBlocked()).toBe(true);
    fireEvent.change(input, { target: { value: '10' } });
    expect(isBlocked()).toBe(false);
  });

  it('a blocked confirm posts nothing when clicked', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 10))])));
    renderDialog();
    fireEvent.change(await screen.findByTestId('software-removal-count'), { target: { value: '9' } });
    fireEvent.click(confirm());
    fireEvent.keyDown(confirm(), { key: 'Enter' });
    await new Promise((r) => setTimeout(r, 20));
    expect(removeCalls()).toHaveLength(0);
  });

  it('a count typed for one opening does not arm the next', async () => {
    fetchMock.mockResolvedValue(json(preview([org(ORG_A, 'Acme', range(1, 10))])));
    const props = { title: { name: 'Zoom', vendor: 'Zoom Video' }, orgId: ORG_A, onClose: vi.fn() };
    const { rerender } = render(<SoftwareRemovalDialog open {...props} />);
    fireEvent.change(await screen.findByTestId('software-removal-count'), { target: { value: '10' } });
    expect(isBlocked()).toBe(false);
    rerender(<SoftwareRemovalDialog open={false} {...props} />);
    rerender(<SoftwareRemovalDialog open {...props} />);
    expect(await screen.findByTestId('software-removal-count')).toHaveValue('');
    expect(isBlocked()).toBe(true);
  });

  it('with a selection, asks the preview for exactly the ticked devices and reports the ones it lists nowhere (#14757)', async () => {
    fetchMock.mockResolvedValueOnce(json(preview(
      [org(ORG_A, 'Acme', [dev(601)], { skipped: { approved: 1 } })],
      { selection: { skipped: { outside_sites: 1 }, dropped: 1 } },
    )));
    const picked = [dev(1), dev(600), dev(601), dev(602)];
    renderDialog({ selection: { deviceIds: picked, rows: [] } });
    const body = await screen.findByTestId('software-removal-preview');
    const previewCall = fetchMock.mock.calls.find(([url]) => url === '/software-inventory/remove/preview')!;
    expect(JSON.parse(String((previewCall[1] as RequestInit).body))).toEqual({ name: 'Zoom', vendor: 'Zoom Video', orgId: ORG_A, deviceIds: picked });
    expect(dialogText()).toMatch(/from 1 device/);
    // No cap message: the preview answered for the selection itself.
    expect(screen.queryByTestId('software-removal-beyond-cap')).toBeNull();
    expect(screen.getByTestId('software-removal-not-in-run').textContent).toMatch(/3 of the selected devices are not removed/);
    // The skips describe the selection, outside-site ids included.
    expect(within(body).getByTestId('software-removal-skip-outside_sites').textContent).toMatch(/1 device/);
    expect(within(body).getByTestId('software-removal-skip-approved').textContent).toMatch(/1 device/);
    expect(screen.getByTestId('software-removal-skipped').textContent).toContain('Not removed');
  });

  it('under a site, previews and removes only that site and offers no keep removing (#14786)', async () => {
    const SITE = '33333333-3333-4333-8333-333333333333';
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), {
      keepRemovingCoverage: { governedByDefaultBlocklist: 2, otherPolicies: [], autoUninstallAlreadyOn: false },
    })])));
    renderDialog({ siteId: SITE });
    await screen.findByTestId('software-removal-preview');
    const previewCall = fetchMock.mock.calls.find(([url]) => url === '/software-inventory/remove/preview')!;
    expect(JSON.parse(String((previewCall[1] as RequestInit).body))).toEqual({ name: 'Zoom', vendor: 'Zoom Video', orgId: ORG_A, siteId: SITE });
    // Keep removing is an organization setting: never offered under a site.
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
    fetchMock.mockResolvedValueOnce(json({ runs: [{ runId: 'r1', orgId: ORG_A, queued: 2, skipped: 0, failed: 0 }], dropped: 0 }));
    fireEvent.click(confirm());
    await waitFor(() => expect(removeCalls()).toHaveLength(1));
    expect(JSON.parse(String((removeCalls()[0]![1] as RequestInit).body))).toEqual({
      name: 'Zoom', vendor: 'Zoom Video', orgId: ORG_A, siteId: SITE, deviceIds: range(1, 2),
    });
  });

  it('with a selection, shows only hostnames and offline counts it knows, and labels skips as the selection\'s', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 3), { samples: [], skipped: { approved: 4 } }),
    ])));
    renderDialog({
      selection: { deviceIds: range(1, 3), rows: [{ id: dev(1), hostname: 'picked-1', status: 'offline' }] },
    });
    const body = await screen.findByTestId('software-removal-preview');
    expect(within(body).getAllByTestId('software-removal-sample').map((n) => n.textContent)).toEqual(['picked-1']);
    expect(body.textContent).not.toContain(dev(2));
    expect(body.textContent).toContain('and 2 more devices');
    // Two selected devices were never shown in this list: their status is unknown here.
    expect(screen.queryByTestId('software-removal-offline')).toBeNull();
    expect(screen.getByTestId('software-removal-skipped').textContent).toContain('Not removed');
  });

  it('with a selection, removes only the selected devices the preview can remove', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 5))])));
    const selected = [dev(2), dev(4), dev(99)];
    renderDialog({
      selection: {
        deviceIds: selected,
        rows: [
          { id: dev(2), hostname: 'picked-2', status: 'offline' },
          { id: dev(4), hostname: 'picked-4', status: 'online' },
        ],
      },
    });
    const body = await screen.findByTestId('software-removal-preview');
    expect(dialogText()).toMatch(/from 2 devices/);
    expect(within(body).getAllByTestId('software-removal-sample').map((n) => n.textContent)).toEqual(['picked-2', 'picked-4']);
    expect(screen.getByTestId('software-removal-not-in-run').textContent).toMatch(/1 of the selected devices is not removed/);
    expect(screen.getByTestId('software-removal-offline').textContent).toMatch(/1 device is offline now/);
    fetchMock.mockResolvedValueOnce(json({ runs: [{ runId: 'r1', orgId: ORG_A, queued: 2, skipped: 0, failed: 0 }], dropped: 0 }));
    fireEvent.click(confirm());
    await waitFor(() => expect(removeCalls()).toHaveLength(1));
    expect(JSON.parse(String((removeCalls()[0]![1] as RequestInit).body)).deviceIds).toEqual([dev(2), dev(4)]);
  });

  it('leaves the dialog open when the server refuses the removal', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2))])));
    const { onClose, onQueued } = renderDialog();
    await screen.findByTestId('software-removal-preview');
    fetchMock.mockResolvedValueOnce(json({ code: 'SOFTWARE_REMOVAL_NOTHING_TO_REMOVE', error: 'None of the selected devices still has this application' }, 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect((showToast.mock.calls.at(-1)![0] as { type: string }).type).toBe('error');
    expect(onQueued).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('keep removing (#14640 W4b)', () => {
  const coverage = (over: Record<string, unknown> = {}) => ({
    governedByDefaultBlocklist: 2,
    otherPolicies: [],
    autoUninstallAlreadyOn: false,
    ...over,
  });
  const keepBox = () => screen.getByTestId('software-removal-keep-removing') as HTMLInputElement;
  const queued = { runs: [{ runId: 'r1', orgId: ORG_A, queued: 2, skipped: 0, failed: 0 }], dropped: 0 };

  beforeEach(() => {
    vi.clearAllMocks();
    authState.user.permissions = [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }];
    window.history.replaceState(null, '', '/software#inventory&app=Zoom&vendor=Zoom%20Video');
  });

  it('shown only with one organization and when the Default Blocklist governs at least one device', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const first = render(
      <SoftwareRemovalDialog open title={{ name: 'Zoom', vendor: 'Zoom Video' }} orgId={null} onClose={vi.fn()} />,
    );
    await screen.findByTestId('software-removal-preview');
    // The checkbox needs a pinned organization, even when the preview carries one line.
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
    first.unmount();

    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() }),
      org(ORG_B, 'Globex', range(10, 2), { keepRemovingCoverage: coverage() }),
    ])));
    const second = render(
      <SoftwareRemovalDialog open title={{ name: 'Zoom', vendor: 'Zoom Video' }} orgId={ORG_A} onClose={vi.fn()} />,
    );
    await screen.findByTestId('software-removal-preview');
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
    second.unmount();

    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2))])));
    const third = render(<SoftwareRemovalDialog open title={{ name: 'Zoom', vendor: 'Zoom Video' }} orgId={ORG_A} onClose={vi.fn()} />);
    await screen.findByTestId('software-removal-preview');
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
    third.unmount();

    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage({ governedByDefaultBlocklist: 0 }) }),
    ])));
    const fourth = render(<SoftwareRemovalDialog open title={{ name: 'Zoom', vendor: 'Zoom Video' }} orgId={ORG_A} onClose={vi.fn()} />);
    await screen.findByTestId('software-removal-preview');
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
    fourth.unmount();

    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage({ governedByDefaultBlocklist: 1 }) }),
    ])));
    render(<SoftwareRemovalDialog open title={{ name: 'Zoom', vendor: 'Zoom Video' }} orgId={ORG_A} onClose={vi.fn()} />);
    expect(await screen.findByTestId('software-removal-keep-removing')).toBeInTheDocument();
    expect(keepBox().checked).toBe(false);
    expect(keepBox().type).toBe('checkbox');
    expect(dialogText()).toContain('Keep removing it when it is found again');
  });

  it('names the policy that governs the rest', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 5), {
        keepRemovingCoverage: coverage({ governedByDefaultBlocklist: 3, otherPolicies: [{ id: 'p1', name: 'Kiosk rules', devices: 2 }] }),
      }),
    ])));
    renderDialog();
    const partial = await screen.findByTestId('software-removal-keep-partial');
    expect(partial.textContent).toContain('"Default Blocklist" governs 3 of the 5 devices');
    expect(dialogText()).toContain('Kiosk rules');
  });

  // #15430 W5
  it.each([
    ['the Default Allowlist', { lists: ['Default Allowlist'] }, '"Default Allowlist"', '"Default Blocklist"', ' On "Default Allowlist" it also covers every application that the list does not name, unless the list allows unknown software.'],
    ['the Default Blocklist for an answer without a name', {}, '"Default Blocklist"', '"Default Allowlist"', ''],
  ])('every text about keep removing names %s', async (_what, named, list, other, more) => {
    fetchMock.mockResolvedValueOnce(json(preview(
      [org(ORG_A, 'Acme', range(1, 500), {
        totalDevices: 640, capped: true,
        keepRemovingCoverage: coverage({ governedByDefaultBlocklist: 600, autoUninstallAlreadyOn: true, ...named }),
      })],
      { totalDevices: 640, capped: true },
    )));
    renderDialog();
    expect(dialogText()).not.toMatch(/Default (Allow|Block)list/);
    const partial = await screen.findByTestId('software-removal-keep-partial');
    expect(partial).toHaveTextContent(`${list} governs 600 of the 640 devices with this application.`);
    expect(screen.getByTestId('software-removal-capped')).toHaveTextContent(`With Keep removing on, ${list} also removes it from the rest of the devices it governs.`);
    expect(screen.getByTestId('software-removal-keep-already-on')).toHaveTextContent(new RegExp(`^Automatic uninstall is already on for ${list}\\. It covers every application that is denied there\\.${more.replaceAll('.', '\\.')}$`));
    expect(dialogText()).toContain(`Turns on Uninstall when found for this application on ${list}, so every device that list governs`);
    expect(dialogText()).not.toContain(other);
  });

  it.each([
    ['with the names', wouldArmAllowlist, `${wouldArmAllowlist.error} (Example Miner)`],
    ['without names, when only unnamed applications are the reason', { ...wouldArmAllowlist, titles: undefined }, wouldArmAllowlist.error],
  ])('a refusal about the Default Allowlist shows the words of the server, %s', async (_what, body, message) => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage({ lists: ['Default Allowlist'] }) })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json(body, 409));
    fireEvent.click(confirm());
    await screen.findByTestId('software-removal-keep-refused');
    expect(showToast.mock.calls).toEqual([[{ type: 'error', message }]]);
  });

  it('does not say partial coverage when the list governs every device', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    await screen.findByTestId('software-removal-keep-removing');
    expect(screen.queryByTestId('software-removal-keep-partial')).toBeNull();
    expect(screen.queryByTestId('software-removal-keep-already-on')).toBeNull();
  });

  it('says autoUninstall is already on when it is', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([
      org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage({ autoUninstallAlreadyOn: true }) }),
    ])));
    renderDialog();
    const note = await screen.findByTestId('software-removal-keep-already-on');
    expect(note.textContent).toContain('Automatic uninstall is already on');
  });

  it('hidden without devices.write', async () => {
    authState.user.permissions = [{ resource: 'devices', action: 'execute' }];
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    await screen.findByTestId('software-removal-preview');
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
  });

  it('hidden without devices.execute', async () => {
    authState.user.permissions = [{ resource: 'devices', action: 'write' }];
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    await screen.findByTestId('software-removal-preview');
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
  });

  const known = (over: Record<string, unknown>) => ({
    activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null, ...over,
  }) as SoftwareRemovalDialogProps['summary'];

  it('says keep removing is on instead of offering it again, and does not post a tick made before it was known (#14796)', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const props = { open: true, title: { name: 'Zoom', vendor: 'Zoom Video' }, orgId: ORG_A, onClose: vi.fn() };
    const view = render(<SoftwareRemovalDialog {...props} summary={null} />);
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    view.rerender(<SoftwareRemovalDialog {...props} summary={known({ keepRemoving: true })} />);
    expect(await screen.findByTestId('software-removal-keep-on')).toHaveTextContent('Keep removing: on');
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
    fetchMock.mockResolvedValueOnce(json(queued));
    fireEvent.click(confirm());
    await waitFor(() => expect(removeCalls()).toHaveLength(1));
    expect(JSON.parse(String((removeCalls()[0]![1] as RequestInit).body))).not.toHaveProperty('keepRemoving');
  });

  it('does not offer keep removing for a name the server refuses it for (#14796)', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog({ title: { name: 'Tool *', vendor: null }, summary: known({ refusal: 'wildcard' }) });
    await screen.findByTestId('software-removal-preview');
    expect(screen.queryByTestId('software-removal-keep-removing')).toBeNull();
    expect(confirm()).toHaveTextContent('Remove from 2 devices');
  });

  it('posts keepRemoving true', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json(queued));
    fireEvent.click(confirm());
    await waitFor(() => expect(removeCalls()).toHaveLength(1));
    expect(JSON.parse(String((removeCalls()[0]![1] as RequestInit).body))).toEqual({
      name: 'Zoom', vendor: 'Zoom Video', orgId: ORG_A, deviceIds: range(1, 2), keepRemoving: true,
    });
  });

  it('says that keep removing is on, and that a list that is not active removes nothing', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json({
      ...queued,
      keepRemoving: { policyId: 'p1', created: false, titles: [], autoUninstallAlreadyOn: false, defaultBlocklistInactive: true, devicesRestarted: 1 },
    }));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: 'Keep removing is on for "Zoom".',
      detail: 'List: "Default Blocklist". Automatic uninstall had given up on 1 device and starts again there. "Default Blocklist" is not active: nothing is removed until it is active again.',
    }));
  });

  it('unticked posts no keepRemoving key', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    await screen.findByTestId('software-removal-keep-removing');
    fetchMock.mockResolvedValueOnce(json(queued));
    fireEvent.click(confirm());
    await waitFor(() => expect(removeCalls()).toHaveLength(1));
    expect(JSON.parse(String((removeCalls()[0]![1] as RequestInit).body))).not.toHaveProperty('keepRemoving');
  });

  it('adds the keep-removing text to the cap note', async () => {
    fetchMock.mockResolvedValueOnce(json(preview(
      [org(ORG_A, 'Acme', range(1, 500), { totalDevices: 640, capped: true, keepRemovingCoverage: coverage() })],
      { totalDevices: 640, capped: true },
    )));
    renderDialog();
    const capped = await screen.findByTestId('software-removal-capped');
    expect(capped.textContent).toContain('Keep removing');
  });

  it('a refused keep removing shows the server\'s message, keeps the dialog open and posts once', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const { onClose, onQueued } = renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json({ ...wouldArmBlocklist, titles: [{ name: 'Paused App' }, { name: 'Other App' }] }, 409));
    fireEvent.click(confirm());
    await screen.findByTestId('software-removal-keep-refused');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringMatching(/would start removing them too.*\(Paused App, Other App\)/),
    }));
    expect(onClose).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
    expect(removeCalls()).toHaveLength(1);
    fireEvent.click(keepBox());
    expect(screen.queryByTestId('software-removal-keep-refused')).toBeNull();
  });

  it('a removal refusal of its own does not suggest unticking keep removing', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json({ error: 'x', code: 'SOFTWARE_REMOVAL_NOTHING_TO_REMOVE' }, 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(screen.queryByTestId('software-removal-keep-refused')).toBeNull();
    expect(removeCalls()).toHaveLength(1);
  });

  it.each([
    ['an uncoded 403 (devices.write, site ceiling, organization access)', 403, { error: 'Access to this organization denied' }],
    ['MFA_REQUIRED', 403, { error: 'MFA required', code: 'MFA_REQUIRED' }],
    ['a validation 400', 400, { error: 'Invalid input' }],
    ['a 500', 500, { error: 'The Default Blocklist was not written' }],
    ['SOFTWARE_POLICY_CHANGED (retry, not untick)', 409, { error: 'raw', code: 'SOFTWARE_POLICY_CHANGED' }],
  ])('%s does not suggest unticking keep removing', async (_label, status, body) => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const { onClose } = renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json(body, status));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(screen.queryByTestId('software-removal-keep-refused')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(removeCalls()).toHaveLength(1);
  });

  it('KEEP_REMOVING_APPROVED shows a friendly message and the untick hint', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json({ error: 'raw', code: 'KEEP_REMOVING_APPROVED' }, 409));
    fireEvent.click(confirm());
    await screen.findByTestId('software-removal-keep-refused');
    const message = String((showToast.mock.calls.at(-1)?.[0] as { message?: string })?.message);
    expect(message).toContain("approved on one of the organization's default software lists");
    expect(message).not.toContain('KEEP_REMOVING_APPROVED');
  });

  it('after a refusal, untick and confirm posts the removal without keepRemoving', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const { onClose } = renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json({ error: 'raw', code: 'KEEP_REMOVING_WOULD_ARM_LIST' }, 409));
    fireEvent.click(confirm());
    await screen.findByTestId('software-removal-keep-refused');
    fireEvent.click(keepBox());
    fetchMock.mockResolvedValueOnce(json(queued));
    fireEvent.click(confirm());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(removeCalls()).toHaveLength(2);
    expect(JSON.parse(String((removeCalls()[1]![1] as RequestInit).body))).not.toHaveProperty('keepRemoving');
  });

  it('SOFTWARE_POLICY_CHANGED shows a friendly message, not the code', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json({ error: 'raw', code: 'SOFTWARE_POLICY_CHANGED' }, 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const message = String((showToast.mock.calls.at(-1)?.[0] as { message?: string })?.message);
    expect(message).toContain('The organization\'s default software lists, or the devices they decide, changed while this removal was being saved');
    expect(message).not.toContain('SOFTWARE_POLICY_CHANGED');
  });

  it('ARM_REMOVE_EXECUTE_DENIED shows a friendly message, not the code', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json({ error: 'raw', code: 'ARM_REMOVE_EXECUTE_DENIED' }, 403));
    fireEvent.click(confirm());
    await screen.findByTestId('software-removal-keep-refused');
    const message = String((showToast.mock.calls.at(-1)?.[0] as { message?: string })?.message);
    expect(message).toContain('devices.execute');
    expect(message).not.toContain('ARM_REMOVE_EXECUTE_DENIED');
  });

  // #15430 W3
  const question = () => screen.queryByTestId('software-list-question');
  const yes = () => fireEvent.click(screen.getByTestId('software-list-question-confirm'));
  const sent = (n: number) => JSON.parse(String((removeCalls()[n]![1] as RequestInit).body));

  it('"keep removing" asks in its own dialog and does not lose what was chosen', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 12), { keepRemovingCoverage: coverage() })])));
    const { onClose } = renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fireEvent.change(screen.getByTestId('software-removal-count'), { target: { value: '12' } });
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(question()).toBeTruthy());
    expect(showToast).not.toHaveBeenCalled();
    // The yes also runs the removal, so the question says so.
    expect(question()).toHaveTextContent('Your yes also removes "Zoom" from 12 devices now.');
    const asked = question()!.closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(asked).getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(removeCalls()).toHaveLength(1);
    expect(keepBox().checked).toBe(true);
    expect(screen.getByTestId('software-removal-count')).toHaveValue('12');
    expect(isBlocked()).toBe(false);
  });

  it('yes repeats the same removal with the codes of both questions', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const { onClose, onQueued } = renderDialog({ title: { name: 'Zoom', vendor: null } });
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json(vendorsQuestion(CODE_A), 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(question()).toBeTruthy());
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_B), 409));
    yes();
    await waitFor(() => expect(question()).toHaveTextContent('MSP Blocklist'));
    fetchMock.mockResolvedValueOnce(json(queued));
    yes();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(sent(0)).not.toHaveProperty('confirm');
    expect(sent(2)).toEqual({ ...sent(0), confirm: { otherVendors: CODE_A, takeover: CODE_B } });
    expect(removeCalls()[2]![1]).toMatchObject({ orgIdOverride: ORG_A });
  });

  it('another title drops the question', async () => {
    fetchMock.mockResolvedValue(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const view = render(<SoftwareRemovalDialog open title={{ name: 'Zoom', vendor: null }} orgId={ORG_A} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(question()).toBeTruthy());
    view.rerender(<SoftwareRemovalDialog open title={{ name: 'Slack', vendor: null }} orgId={ORG_A} onClose={vi.fn()} />);
    expect(question()).toBeNull();
  });

  it.each([
    ['organization in the header', () => useOrgStore.setState({ currentOrgId: ORG_B } as never)],
    ['filter of the devices', () => {
      window.location.hash = writeListHash(window.location.hash, { ...parseListHash('', { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX }), search: 'x' }, { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX });
      window.dispatchEvent(new Event('hashchange'));
    }],
  ])('another %s drops the question', async (_what, change) => {
    useOrgStore.setState({ currentOrgId: ORG_A } as never);
    fetchMock.mockResolvedValue(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(question()).toBeTruthy());
    act(() => change());
    expect(question()).toBeNull();
    expect(removeCalls()).toHaveLength(1);
  });

  it('a question that comes after the dialog was closed says that nothing was removed either', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Acme' }] } as never);
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    const props = { title: { name: 'Zoom', vendor: null }, orgId: ORG_A, onClose: vi.fn() };
    const view = render(<SoftwareRemovalDialog open {...props} />);
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    fireEvent.click(confirm());
    view.rerender(<SoftwareRemovalDialog open={false} {...props} />);
    await act(async () => answer(json(takeoverQuestion(), 409)));
    await waitFor(() => expect(showToast.mock.calls).toEqual([[{
      type: 'warning',
      message: '"Zoom" was not removed in Acme, and nothing was saved: Breeze has a question first. Remove it from devices there again to see it.',
    }]]));
  });

  it('a removal without keep removing is never asked about', async () => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    await screen.findByTestId('software-removal-keep-removing');
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(question()).toBeNull();
  });

  it.each([
    ['a switched-off list', listOffRefusal, 'switched off: "Default Blocklist"'],
    ['a required title', requiredRefusal, 'The rule "Zoom*" requires this application.'],
    ['managed software', managedRefusal, 'through the configuration policy "Security Baseline"'],
  ])('a refusal of the keep removing step says why and suggests unticking: %s', async (_what, body, text) => {
    fetchMock.mockResolvedValueOnce(json(preview([org(ORG_A, 'Acme', range(1, 2), { keepRemovingCoverage: coverage() })])));
    renderDialog();
    fireEvent.click(await screen.findByTestId('software-removal-keep-removing'));
    fetchMock.mockResolvedValueOnce(json(body, 409));
    fireEvent.click(confirm());
    await screen.findByTestId('software-removal-keep-refused');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining(text) }));
  });
});
