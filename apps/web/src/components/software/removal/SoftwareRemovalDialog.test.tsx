import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import { fetchWithAuth } from '../../../stores/auth';
import { decodeListFilter, parseListHash } from '../../shared/list/useListHashState';
import { readDrawerHash } from '../softwareDeviceList';
import SoftwareRemovalDialog, { type SoftwareRemovalDialogProps } from './SoftwareRemovalDialog';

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
    expect(await screen.findByTestId('software-removal-empty')).toBeInTheDocument();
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

  it('says when ticked devices are past the devices one removal covers', async () => {
    fetchMock.mockResolvedValueOnce(json(preview(
      [org(ORG_A, 'Acme', range(1, 500), { totalDevices: 640, capped: true })],
      { totalDevices: 640, capped: true },
    )));
    renderDialog({ selection: { deviceIds: [dev(1), dev(600), dev(601)], rows: [] } });
    const beyond = await screen.findByTestId('software-removal-beyond-cap');
    expect(beyond.textContent).toContain('2');
    expect(beyond.textContent).toContain('500');
    expect(screen.queryByTestId('software-removal-not-in-run')).toBeNull();
  });

  it('with a selection, shows only hostnames and offline counts it knows, and labels skips as title-wide', async () => {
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
    expect(screen.getByTestId('software-removal-skipped').textContent).toContain('Skipped across every device with this application');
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
