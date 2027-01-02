/**
 * #8137 — the device Alerts tab must show alert status and offer
 * Acknowledge / Resolve / Suppress (permission-gated, via the shared
 * useAlertActions hook) and link each row to /alerts/<id>.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';
import DeviceAlertHistory from './DeviceAlertHistory';
import { useOrgStore } from '../../stores/orgStore';
import { RecordOrgProvider } from '../../hooks/useRecordOrg';

const h = vi.hoisted(() => ({
  granted: new Set<string>(),
  fetch: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: h.fetch };
});
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
  hasPermission: (_p: unknown, r: string, a: string) => h.granted.has(`${r}:${a}`),
}));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => h.toast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const json = (payload: unknown, ok = true, status = ok ? 200 : 500) =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const row = (id: string, status: string) => ({
  id,
  title: `Alert ${id}`,
  message: `Message ${id}`,
  severity: 'warning',
  status,
  createdAt: '2026-02-09T09:00:00.000Z',
});

let rows: ReturnType<typeof row>[];
let listCalls: number;
let actionResponse: () => Response;

beforeEach(() => {
  vi.clearAllMocks();
  h.granted.clear();
  listCalls = 0;
  rows = [row('a1', 'active'), row('a2', 'acknowledged'), row('a3', 'resolved'), row('a4', 'suppressed')];
  actionResponse = () => json({ success: true });
  h.fetch.mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.startsWith('/devices/dev-1/alerts')) {
      listCalls += 1;
      return Promise.resolve(json({ data: rows }));
    }
    if (method === 'POST' && url.startsWith('/alerts/')) return Promise.resolve(actionResponse());
    return Promise.resolve(json({ error: 'unexpected' }, false, 404));
  });
});

const renderIt = async () => {
  render(<DeviceAlertHistory deviceId="dev-1" timezone="UTC" />);
  await screen.findByTestId('device-alert-row-a1');
};
const btn = (kind: string, id: string) => screen.queryByTestId(`device-alert-${kind}-${id}`);

describe('DeviceAlertHistory — severity and the tab', () => {
  it('keeps its heading in one line and its sign whole beside the filters', async () => {
    await renderIt();
    const heading = screen.getByRole('heading', { name: 'Alert History' });
    expect(heading).toHaveClass('sm:whitespace-nowrap');
    expect(heading.parentElement).toHaveClass('shrink-0');
    expect(heading.parentElement!.querySelector('svg')).toHaveClass('shrink-0');
  });

  it('shows the severity as the Alerts page does, and tells the tab after an action', async () => {
    h.granted.add('alerts:acknowledge');
    rows = [{ ...row('a1', 'active'), severity: 'high' }];
    const onChanged = vi.fn();
    render(<DeviceAlertHistory deviceId="dev-1" timezone="UTC" onChanged={onChanged} />);
    expect(within(await screen.findByTestId('device-alert-row-a1')).getByText('High')).toHaveClass('text-orange-800');
    expect(onChanged).not.toHaveBeenCalled();
    fireEvent.click(btn('ack', 'a1')!);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
});

describe('DeviceAlertHistory — status + link', () => {
  it('shows a status badge on every row and links the title to /alerts/<id>', async () => {
    await renderIt();
    expect(screen.getByTestId('device-alert-status-a1')).toHaveTextContent('Active');
    expect(screen.getByTestId('device-alert-status-a2')).toHaveTextContent('Acknowledged');
    expect(screen.getByTestId('device-alert-status-a3')).toHaveTextContent('Resolved');
    expect(screen.getByTestId('device-alert-status-a4')).toHaveTextContent('Suppressed');
    expect(screen.getByTestId('device-alert-link-a1')).toHaveAttribute('href', '/alerts/a1');
  });
});

describe('DeviceAlertHistory — structure (#9030)', () => {
  it('opens the tab with an h2 and renders rows as one bordered list, each linked to its alert', async () => {
    await renderIt();
    expect(screen.getByRole('heading', { level: 2, name: 'Alert History' })).toBeInTheDocument();
    const rowEl = screen.getByTestId('device-alert-row-a1');
    expect(rowEl.className).not.toMatch(/(^|\s)border(\s|$)/);
    expect(rowEl.className).not.toContain('rounded-md');
    expect(rowEl.parentElement!.className).toContain('divide-y');
    expect(within(rowEl).getByRole('link')).toHaveAttribute('href', '/alerts/a1');
  });

  it('keeps the date-range filter visually lighter than the list (no filled Apply)', async () => {
    await renderIt();
    const apply = screen.getByRole('button', { name: /apply/i });
    expect(apply.className).not.toMatch(/(^|\s)bg-primary(\s|$)/);
  });
});

describe('DeviceAlertHistory — buttons by status and permission', () => {
  it('renders no action buttons without permissions', async () => {
    await renderIt();
    for (const id of ['a1', 'a2', 'a3', 'a4']) {
      for (const k of ['ack', 'resolve', 'suppress']) expect(btn(k, id)).toBeNull();
    }
  });

  it('alerts:acknowledge grants Ack on active rows only', async () => {
    h.granted.add('alerts:acknowledge');
    await renderIt();
    expect(btn('ack', 'a1')).not.toBeNull();
    expect(btn('ack', 'a2')).toBeNull();
    expect(btn('ack', 'a3')).toBeNull();
    expect(btn('resolve', 'a1')).toBeNull();
    expect(btn('suppress', 'a1')).toBeNull();
  });

  it('alerts:write grants Resolve (active/ack) and Suppress (not resolved/suppressed), not Ack', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    expect(btn('ack', 'a1')).toBeNull();
    expect(btn('resolve', 'a1')).not.toBeNull();
    expect(btn('resolve', 'a2')).not.toBeNull();
    expect(btn('resolve', 'a3')).toBeNull();
    expect(btn('resolve', 'a4')).toBeNull();
    expect(btn('suppress', 'a1')).not.toBeNull();
    expect(btn('suppress', 'a2')).not.toBeNull();
    expect(btn('suppress', 'a3')).toBeNull();
    expect(btn('suppress', 'a4')).toBeNull();
  });
});

describe('DeviceAlertHistory — actions refetch the device list', () => {
  it('acknowledge POSTs and refetches', async () => {
    h.granted.add('alerts:acknowledge');
    await renderIt();
    fireEvent.click(btn('ack', 'a1')!);
    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith('/alerts/a1/acknowledge', expect.objectContaining({ method: 'POST' })),
    );
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
  });

  it('resolve asks first and names the alert', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    fireEvent.click(btn('resolve', 'a1')!);
    expect(await screen.findByRole('dialog', { name: 'Resolve this alert?' })).toHaveTextContent('Alert a1');
    expect(h.fetch).not.toHaveBeenCalledWith('/alerts/a1/resolve', expect.anything());
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith('/alerts/a1/resolve', expect.objectContaining({ method: 'POST', body: '{"note":""}' })),
    );
  });

  it('ends a suppression without sending a status', async () => {
    h.granted.add('alerts:write');
    actionResponse = () => json({ status: 'active', suppressedUntil: null });
    await renderIt();
    fireEvent.click(btn('unsuppress', 'a4')!);
    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith('/alerts/a4/unsuppress', expect.objectContaining({ method: 'POST', body: '{}' })),
    );
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
  });

  it('resolve with a note POSTs the note and refetches', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    fireEvent.click(btn('resolve', 'a1')!);
    fireEvent.change(await screen.findByTestId('alert-resolve-note'), { target: { value: 'rebooted' } });
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith(
        '/alerts/a1/resolve',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ note: 'rebooted' }) }),
      ),
    );
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
  });

  it('a 409 on resolve refreshes the list instead of leaving a stale Resolve button', async () => {
    h.granted.add('alerts:write');
    actionResponse = () => json({ error: 'already resolved' }, false, 409);
    await renderIt();
    fireEvent.click(btn('resolve', 'a1')!);
    fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
  });

  it('a 500 on resolve does not refetch', async () => {
    h.granted.add('alerts:write');
    actionResponse = () => json({ error: 'boom' }, false, 500);
    await renderIt();
    fireEvent.click(btn('resolve', 'a1')!);
    fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(listCalls).toBe(1);
  });

  it('a failed post-action refetch keeps the list (no error screen)', async () => {
    h.granted.add('alerts:acknowledge');
    await renderIt();
    h.fetch.mockImplementation((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') return Promise.resolve(json({ error: 'down' }, false, 500));
      return Promise.resolve(json({ success: true }));
    });
    fireEvent.click(btn('ack', 'a1')!);
    await waitFor(() => expect(screen.getByTestId('device-alert-status-a1')).toHaveTextContent('Acknowledged'));
    expect(screen.queryByText(/Failed to fetch alert history/i)).toBeNull();
    expect(screen.getByTestId('device-alert-row-a2')).toBeInTheDocument();
  });

  it('acknowledge failure toasts and does not refetch', async () => {
    h.granted.add('alerts:acknowledge');
    actionResponse = () => json({ error: 'nope' }, false, 500);
    await renderIt();
    fireEvent.click(btn('ack', 'a1')!);
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(listCalls).toBe(1);
    expect(screen.getByTestId('device-alert-status-a1')).toHaveTextContent('Active');
  });

  it('suppress failure never shows the new badge and shows the server reason', async () => {
    h.granted.add('alerts:write');
    actionResponse = () => json({ error: 'Cannot suppress a resolved alert' }, false, 409);
    await renderIt();
    fireEvent.click(btn('suppress', 'a1')!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^suppress$/i }));
    await waitFor(() =>
      expect(h.toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Cannot suppress a resolved alert' }),
      ),
    );
    expect(screen.getByTestId('device-alert-status-a1')).toHaveTextContent('Active');
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2)); // 409 re-syncs from the server
  });

  it('undo lifts the suppression and the request carries an `until`', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    fireEvent.click(btn('suppress', 'a1')!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^suppress$/i }));
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'undo' })));
    const post = h.fetch.mock.calls.find(([u]) => u === '/alerts/a1/suppress')!;
    expect(JSON.parse((post[1] as RequestInit).body as string)).toEqual({ until: expect.any(String) });
    const undo = h.toast.mock.calls.map((c) => c[0]).find((a) => a.type === 'undo');
    undo.onUndo();
    await waitFor(() => expect(screen.getByTestId('device-alert-status-a1')).toHaveTextContent('Active'));
  });

  it('suppress dialog confirm: happy path POSTs and refetches', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    fireEvent.click(btn('suppress', 'a1')!);
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getAllByRole('button').find((b) => /suppress/i.test(b.textContent ?? '') && !/cancel/i.test(b.textContent ?? ''));
    fireEvent.click(confirm!);
    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith('/alerts/a1/suppress', expect.objectContaining({ method: 'POST' })),
    );
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'undo' }));
  });
});

describe('DeviceAlertHistory — reads that answer out of order', () => {
  it('an older read that answers last does not bring an old status back', async () => {
    h.granted.add('alerts:acknowledge');
    h.granted.add('alerts:write');
    rows = [row('a1', 'active'), row('a2', 'active')];
    await renderIt();
    const reads: Array<(r: Response) => void> = [];
    const base = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url: string, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'GET' ? new Promise<Response>((r) => { reads.push(r); }) : base(url, init));
    fireEvent.click(btn('ack', 'a1')!);
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.click(btn('ack', 'a2')!);
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => { reads[1]!(json({ data: [row('a1', 'acknowledged'), row('a2', 'acknowledged')] })); });
    await act(async () => { reads[0]!(json({ data: [row('a1', 'acknowledged'), row('a2', 'active')] })); });
    expect(screen.getByTestId('device-alert-status-a2')).toHaveTextContent('Acknowledged');
  });
});

describe('DeviceAlertHistory — suppressed until, and Dismiss', () => {
  const withEnd = (suppressedUntil: string | null | undefined) => {
    rows = rows.map((r) => (r.id === 'a4' ? { ...r, suppressedUntil } : { ...r, suppressedUntil: null }));
  };

  it.each([
    ['a time', '2030-05-06T07:08:00Z', /^Suppressed until .*2030/],
    ['no end', null, /^Suppressed with no end date$/],
  ])('says until when an alert is suppressed: %s', async (_name, until, text) => {
    withEnd(until);
    await renderIt();
    expect(within(screen.getByTestId('device-alert-row-a4')).getByTestId('alert-suppressed-until')).toHaveTextContent(text);
    // Only the suppressed alert says so, and the rows need no second read.
    expect(screen.getAllByTestId('alert-suppressed-until')).toHaveLength(1);
    expect(h.fetch.mock.calls.filter(([u]) => String(u).startsWith('/alerts?'))).toHaveLength(0);
  });

  it('claims nothing when the answer does not carry the end, and does not read it elsewhere', async () => {
    h.granted.add('alerts:read');
    withEnd(undefined);
    await renderIt();
    expect(screen.queryByTestId('alert-suppressed-until')).toBeNull();
    expect(h.fetch.mock.calls.filter(([u]) => String(u).startsWith('/alerts?'))).toHaveLength(0);
  });

  it('shows what the action answered until the rows are read again', async () => {
    h.granted.add('alerts:write');
    withEnd('2030-05-06T07:08:00Z');
    actionResponse = () => json({ status: 'suppressed', suppressedUntil: null });
    await renderIt();
    const base = h.fetch.getMockImplementation()!;
    // The later reads never answer: what is on screen then is what the page kept.
    h.fetch.mockImplementation((url: string, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'GET' ? new Promise<Response>(() => {}) : base(url, init));
    fireEvent.click(btn('unsuppress', 'a4')!);
    await waitFor(() => expect(within(screen.getByTestId('device-alert-row-a4')).getByTestId('alert-suppressed-until')).toHaveTextContent('Suppressed with no end date'));
  });

  it('Dismiss asks with the shared question, then sends', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    fireEvent.click(btn('dismiss', 'a3')!);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Alert a3');
    expect(h.fetch).not.toHaveBeenCalledWith('/alerts/a3/dismiss', expect.anything());
    fireEvent.click(screen.getByTestId('alert-dismiss-confirm'));
    await waitFor(() => expect(h.fetch).toHaveBeenCalledWith('/alerts/a3/dismiss', expect.objectContaining({ method: 'POST' })));
  });
});

describe('DeviceAlertHistory — what the Alerts list shows of an alert too', () => {
  it('colours the status as the Alerts list does', async () => {
    await renderIt();
    expect(screen.getByTestId('device-alert-status-a1')).toHaveClass('text-destructive-ink');
    expect(screen.getByTestId('device-alert-status-a2')).toHaveClass('text-warning-ink');
    expect(screen.getByTestId('device-alert-status-a3')).toHaveClass('text-success-ink');
  });

  it('shows the message under the title, but not when it only repeats the title', async () => {
    rows = [{ ...row('a1', 'active'), message: 'Volume C: has 6.8 GB free' }, { ...row('a2', 'active'), message: 'Alert a2' }];
    await renderIt();
    expect(within(screen.getByTestId('device-alert-row-a1')).getByText('Volume C: has 6.8 GB free')).toBeInTheDocument();
    expect(within(screen.getByTestId('device-alert-row-a2')).getAllByText('Alert a2')).toHaveLength(1);
  });

  // Only GET /alerts carries these, and the tab reads it for a severity.
  const withVerdict = async (...granted: string[]) => {
    ['alerts:read', ...granted].forEach((g) => h.granted.add(g));
    const listed = [{
      ...row('a1', 'active'), severity: 'high', stale: true, deviceOfflineSince: '2026-02-09T08:00:00.000Z',
      aiVerdict: { id: 'v1', classification: 'actionable', confidence: 0.9, rationale: 'Repeats each night', feedback: null },
    }, { ...row('a2', 'active'), severity: 'high' }];
    h.fetch.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/alerts?') ? json({ data: listed, pagination: { total: 2 } }) : json({}, false, 404)));
    window.location.hash = '#alerts&alertSeverity=high';
    await renderIt();
  };
  afterEach(() => { window.location.hash = ''; });

  it('shows the AI verdict and that the device is offline when the answer carries them', async () => {
    await withVerdict('ai_agents:read');
    const first = within(screen.getByTestId('device-alert-row-a1'));
    expect(first.getByTestId('alert-verdict-badge')).toHaveTextContent('90%');
    expect(first.getByTestId('alert-verdict-feedback-up')).toBeInTheDocument();
    expect(first.getByTestId('alert-stale')).toHaveTextContent('Device offline');
    const second = within(screen.getByTestId('device-alert-row-a2'));
    expect(second.queryByTestId('alert-verdict-badge')).toBeNull();
    expect(second.queryByTestId('alert-stale')).toBeNull();
  });

  it('shows the AI verdict without the vote to a person who may not vote', async () => {
    await withVerdict();
    expect(screen.getByTestId('alert-verdict-badge')).toHaveTextContent('90%');
    expect(screen.queryByTestId('alert-verdict-feedback-up')).toBeNull();
    expect(screen.queryByTestId('alert-verdict-feedback-down')).toBeNull();
  });
});

describe('DeviceAlertHistory — a ticket from an alert', () => {
  const linked = (tickets: unknown[] | 'fails') => {
    const list = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url: string, init?: RequestInit) => {
      if (/^\/alerts\/[^/]+\/tickets$/.test(url)) return Promise.resolve(tickets === 'fails' ? json({}, false, 500) : json({ data: tickets }));
      if (url === '/ticket-categories') return Promise.resolve(json({ data: [] }));
      return list(url, init);
    });
  };
  beforeEach(() => useOrgStore.setState({ serviceManagementMode: 'native' }));

  it('is offered with the permission to write tickets, and only while Breeze keeps the tickets', async () => {
    h.granted.add('tickets:write');
    await renderIt();
    expect(btn('create-ticket', 'a1')).not.toBeNull();
    act(() => useOrgStore.setState({ serviceManagementMode: 'external' }));
    expect(btn('create-ticket', 'a1')).toBeNull();
  });

  it('names its alert to a screen reader', async () => {
    h.granted.add('tickets:write');
    await renderIt();
    expect(screen.getByRole('button', { name: 'Create ticket: Alert a1' })).toBe(btn('create-ticket', 'a1'));
  });

  it('sends every request of the dialog for the organization of the device', async () => {
    h.granted.add('tickets:write');
    linked([]);
    render(<RecordOrgProvider value="org-device"><DeviceAlertHistory deviceId="dev-1" timezone="UTC" /></RecordOrgProvider>);
    fireEvent.click(await screen.findByTestId('device-alert-create-ticket-a2'));
    fireEvent.click(await screen.findByTestId('alert-ticket-submit'));
    await waitFor(() => expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull());
    const sent = h.fetch.mock.calls.filter(([url]) => /tickets$|create-ticket$|^\/ticket-categories/.test(url));
    expect(sent.map(([url]) => url).sort()).toEqual(['/alerts/a2/create-ticket', '/alerts/a2/tickets', '/ticket-categories']);
    for (const [, init] of sent) expect(init).toMatchObject({ orgIdOverride: 'org-device' });
  });

  it('closes the dialog, for good, when Breeze stops keeping the tickets', async () => {
    h.granted.add('tickets:write');
    linked([]);
    await renderIt();
    fireEvent.click(btn('create-ticket', 'a1')!);
    await screen.findByTestId('alert-ticket-dialog');
    act(() => useOrgStore.setState({ serviceManagementMode: 'external' }));
    expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull();
    act(() => useOrgStore.setState({ serviceManagementMode: 'native' }));
    expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull();
  });

  it('opens no dialog when that happened while it looked for an open ticket', async () => {
    h.granted.add('tickets:write');
    let answer!: () => void;
    const list = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url: string, init?: RequestInit) =>
      (url === '/alerts/a1/tickets' ? new Promise((done) => { answer = () => done(json({ data: [] })); }) : list(url, init)));
    await renderIt();
    fireEvent.click(btn('create-ticket', 'a1')!);
    act(() => useOrgStore.setState({ serviceManagementMode: 'external' }));
    await act(async () => answer());
    expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull();
    act(() => useOrgStore.setState({ serviceManagementMode: 'native' }));
    expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull();
  });

  it('is not offered without that permission', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    expect(btn('create-ticket', 'a1')).toBeNull();
  });

  it('waits disabled between the press and the dialog', async () => {
    h.granted.add('tickets:write');
    let answer!: () => void;
    const list = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url: string, init?: RequestInit) =>
      (url === '/alerts/a1/tickets' ? new Promise((done) => { answer = () => done(json({ data: [] })); }) : list(url, init)));
    await renderIt();
    const button = btn('create-ticket', 'a1')!;
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    expect(h.fetch.mock.calls.filter(([url]) => url === '/alerts/a1/tickets')).toHaveLength(1);
    expect(btn('create-ticket', 'a2')).not.toHaveAttribute('aria-disabled');
    await act(async () => answer());
    expect(await screen.findByTestId('alert-ticket-dialog')).toBeInTheDocument();
    expect(button).not.toHaveAttribute('aria-disabled');
  });

  it('opens the dialog of the Alerts list for this alert, warns of an open ticket, and creates one', async () => {
    h.granted.add('tickets:write');
    linked([{ id: 't0', internalNumber: 'T-8', subject: 'Old', status: 'closed' }, { id: 't1', internalNumber: 'T-9', subject: 'Same', status: 'open' }]);
    const onChanged = vi.fn();
    render(<DeviceAlertHistory deviceId="dev-1" timezone="UTC" onChanged={onChanged} />);
    fireEvent.click(await screen.findByTestId('device-alert-create-ticket-a2'));
    expect(await screen.findByTestId('alert-ticket-duplicate-warning')).toHaveTextContent('T-9');
    expect(screen.getByTestId('alert-ticket-subject')).toHaveValue('Alert a2');
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));
    await waitFor(() => expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull());
    expect(h.fetch.mock.calls.some(([url, init]) => url === '/alerts/a2/create-ticket' && init?.method === 'POST')).toBe(true);
    expect(onChanged).toHaveBeenCalled();
  });

  it('says when it could not be checked whether a ticket is open', async () => {
    h.granted.add('tickets:write');
    linked('fails');
    await renderIt();
    fireEvent.click(btn('create-ticket', 'a1')!);
    expect(await screen.findByTestId('alert-ticket-duplicate-check-failed')).toBeInTheDocument();
  });
});

describe('DeviceAlertHistory — a ticket in the PSA', () => {
  beforeEach(() => useOrgStore.setState({ serviceManagementMode: 'external' }));
  const posts = () => h.fetch.mock.calls.filter(([, init]) => init?.method === 'POST');

  it('is offered for the open alerts only, in place of the ticket in Breeze', async () => {
    h.granted.add('tickets:write');
    rows = [...rows, row('a5', 'dismissed')];
    await renderIt();
    expect(rows.filter(({ id }) => btn('create-psa-ticket', id)).map(({ id }) => id)).toEqual(['a1', 'a2']);
    expect(rows.filter(({ id }) => btn('create-ticket', id))).toEqual([]);
    expect(btn('create-psa-ticket', 'a1')).toHaveTextContent('Create PSA ticket');
    expect(screen.getByRole('button', { name: 'Create PSA ticket: Alert a1' })).toBe(btn('create-psa-ticket', 'a1'));
  });

  it.each(['native', 'off'] as const)('is not offered when tickets are %s', async (mode) => {
    h.granted.add('tickets:write');
    useOrgStore.setState({ serviceManagementMode: mode });
    await renderIt();
    expect(btn('create-psa-ticket', 'a1')).toBeNull();
  });

  it('is not offered without the permission to write tickets', async () => {
    h.granted.add('alerts:write');
    await renderIt();
    expect(btn('create-psa-ticket', 'a1')).toBeNull();
  });

  it('requests it once, for the organization of the device, and waits disabled for the answer', async () => {
    h.granted.add('tickets:write');
    let answer!: () => void;
    const list = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url: string, init?: RequestInit) => (url.endsWith('/psa-ticket')
      ? new Promise((done) => { answer = () => done(json({ result: 'admitted', data: { createState: 'never_attempted' } }, true, 202)); })
      : list(url, init)));
    render(<RecordOrgProvider value="org-device"><DeviceAlertHistory deviceId="dev-1" timezone="UTC" /></RecordOrgProvider>);
    const button = await screen.findByTestId('device-alert-create-psa-ticket-a2');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    expect(posts()).toEqual([['/alerts/a2/psa-ticket', expect.objectContaining({ method: 'POST', orgIdOverride: 'org-device' })]]);
    await act(async () => answer());
    expect(h.toast).toHaveBeenCalledExactlyOnceWith({ type: 'success', message: 'PSA ticket requested' });
    expect(button).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull();
  });

  it('says when the PSA has a ticket for the alert already', async () => {
    h.granted.add('tickets:write');
    actionResponse = () => json({ result: 'exists', data: { createState: 'created', externalTicketNumber: '4711' } });
    await renderIt();
    fireEvent.click(btn('create-psa-ticket', 'a1')!);
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith({ type: 'info', message: 'This alert already has a PSA ticket: 4711.' }));
  });
});
