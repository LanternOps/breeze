import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SendMessageDialog, { type MessageTargetDevice } from './SendMessageDialog';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { runAction } from '@/lib/runAction';

vi.mock('@/stores/auth', async () => {
  const actual = await vi.importActual<typeof import('@/stores/auth')>('@/stores/auth');
  return { ...actual, fetchWithAuth: vi.fn() };
});

vi.mock('@/lib/runAction', async () => {
  const actual = await vi.importActual<typeof import('@/lib/runAction')>('@/lib/runAction');
  return {
    ...actual,
    runAction: vi.fn(async (opts: { request: () => Promise<Response> }) => {
      const res = await opts.request();
      const data = await res.json();
      if (!res.ok) throw new actual.ActionError('failed', res.status, undefined, data);
      return data;
    }),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
// The send tests below only see the sends: the availability read on open is answered "may be on" and kept out of this mock.
const sendMock = vi.fn();
const runActionMock = vi.mocked(runAction);

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function devices(n: number, agentVersion = '0.100.0'): MessageTargetDevice[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    hostname: `host-${i}`,
    osType: 'windows' as const,
    agentVersion,
  }));
}

function lastBody(): Record<string, unknown> {
  const call = sendMock.mock.calls[sendMock.mock.calls.length - 1]!;
  return JSON.parse(String((call[1] as RequestInit).body));
}

async function compose(title = 'Reboot tonight', body = 'Please save your work.\nSecond line') {
  await userEvent.type(screen.getByTestId('send-message-title'), title);
  // userEvent treats "\n" in type() as Enter, which is what a textarea wants.
  await userEvent.type(screen.getByTestId('send-message-body'), body);
}

const okResponse = (n = 1) => ({
  batchId: 'b1',
  deviceCount: n,
  results: [{ deviceId: 'd1', orgId: 'o1', status: 'queued', commandId: 'c1' }],
});

describe('SendMessageDialog availability pre-flight (#14587)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    window.history.replaceState(null, '', '/devices');
  });

  it('asks on open and, when messaging is off, says so before the compose form with Send disabled', async () => {
    fetchMock.mockResolvedValue(json({ available: false }));
    const ds = devices(2);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
    const notice = await screen.findByTestId('send-message-unavailable');
    expect(notice.textContent).toBe('Endpoint messaging is not enabled for this organization.');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/endpoint-messages/availability');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ targets: { deviceIds: ds.map((d) => d.id) } });
    await compose();
    expect((screen.getByTestId('send-message-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows no notice and allows sending when messaging may be on', async () => {
    fetchMock.mockResolvedValue(json({ available: true }));
    const ds = devices(1);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
    await compose();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('send-message-unavailable')).toBeNull();
    expect((screen.getByTestId('send-message-submit') as HTMLButtonElement).disabled).toBe(false);
  });

  it('does not block the compose form when the availability read fails', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    const ds = devices(1);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
    await compose();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('send-message-unavailable')).toBeNull();
    expect((screen.getByTestId('send-message-submit') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('SendMessageDialog', () => {
  beforeEach(() => {
    sendMock.mockReset();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url, init) =>
      url === '/endpoint-messages/availability' ? json({ available: true }) : sendMock(url, init));
    runActionMock.mockClear();
    window.history.replaceState(null, '', '/devices');
  });

  it('posts through runAction to /endpoint-messages with the composed message', async () => {
    sendMock.mockResolvedValue(json(okResponse()));
    const ds = devices(2);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));

    await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
    const [url, init] = sendMock.mock.calls[0]!;
    expect(url).toBe('/endpoint-messages');
    expect((init as RequestInit).method).toBe('POST');
    expect(lastBody()).toMatchObject({
      title: 'Reboot tonight',
      body: 'Please save your work.\nSecond line',
      severity: 'info',
      requiresAck: false,
      expiresInMinutes: 1440,
      targets: { deviceIds: ds.map((d) => d.id) },
    });
    expect(lastBody().messageId).toMatch(UUID);
    expect(lastBody()).not.toHaveProperty('confirmedCount');
    await screen.findByTestId('send-message-result');
  });

  it('still sends on a non-secure origin where crypto.randomUUID is undefined (#12802)', async () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real), subtle: real.subtle });
    try {
      sendMock.mockResolvedValue(json(okResponse()));
      const ds = devices(1);
      render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
      await compose();
      await userEvent.click(screen.getByTestId('send-message-submit'));

      await waitFor(() => expect(sendMock).toHaveBeenCalledTimes(1));
      expect(sendMock.mock.calls[0]![0]).toBe('/endpoint-messages');
      expect(lastBody().messageId).toMatch(UUID);
      await screen.findByTestId('send-message-result');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preview shows exactly the submitted title and body', async () => {
    sendMock.mockResolvedValue(json(okResponse()));
    const ds = devices(1);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: [ds[0]!.id] }} devices={ds} />);
    await compose('Maintenance soon', 'Line one\nLine two');
    const previewTitle = screen.getByTestId('message-preview-title').textContent;
    const previewBody = screen.getByTestId('message-preview-body').textContent;
    expect(screen.getByTestId('message-preview-card').textContent).toContain('Sent by your IT provider');
    await userEvent.click(screen.getByTestId('send-message-submit'));
    await waitFor(() => expect(sendMock).toHaveBeenCalled());
    expect(lastBody().title).toBe(previewTitle);
    expect(lastBody().body).toBe(previewBody);
    expect(previewTitle).toBe('Maintenance soon');
    expect(previewBody).toBe('Line one\nLine two');
  });

  it('keeps what the page has in the address while it is open, and gives it back on close', () => {
    window.history.replaceState(null, '', '/devices/compare#ids=a,b&metric=ram');
    const { unmount } = render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ['d1'] }} />);
    expect(window.location.hash).toBe('#ids=a,b&metric=ram&send-message=compose');
    unmount();
    expect(window.location.hash).toBe('#ids=a,b&metric=ram');
    window.history.replaceState(null, '', '/devices/compare');
  });

  it.each(['/devices/d2#alerts', '/devices/compare#ids=c,d'])('writes nothing into the address of %s when Back leaves the dialog', (next) => {
    window.history.replaceState(null, '', '/devices/compare#ids=a,b');
    const { unmount } = render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ['d1'] }} />);
    window.history.replaceState(null, '', next);
    unmount();
    expect(window.location.pathname + window.location.hash).toBe(next);
    window.history.replaceState(null, '', '/devices/compare');
  });

  it('an answer that comes after Back, or after the dialog closed, writes nothing into the address', async () => {
    window.history.replaceState(null, '', '/organizations/o1#devices');
    let answer!: (response: Response) => void;
    sendMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const ds = devices(1);
    const dialog = (open: boolean) => <SendMessageDialog open={open} onClose={() => {}} targets={{ deviceIds: [ds[0]!.id] }} devices={ds} />;
    const { rerender } = render(dialog(true));
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    window.history.replaceState(null, '', '/organizations/o1#contacts');
    await act(async () => answer(json(okResponse())));
    expect(window.location.hash).toBe('#contacts');
    rerender(dialog(false));
    rerender(dialog(true));
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    rerender(dialog(false));
    await act(async () => answer(json(okResponse())));
    expect(window.location.hash).toBe('#contacts');
    window.history.replaceState(null, '', '/devices/compare');
  });

  it('requires the confirm step above 100 devices and sends confirmedCount', async () => {
    sendMock.mockResolvedValue(json(okResponse(101)));
    const ds = devices(101);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));

    expect(sendMock).not.toHaveBeenCalled();
    await screen.findByTestId('send-message-confirm');
    expect(screen.getByTestId('send-message-confirm-count').textContent).toContain('101');
    expect(screen.getByTestId('message-preview-title').textContent).toBe('Reboot tonight');
    expect(window.location.hash).toBe('#send-message=confirm');

    await userEvent.click(screen.getByTestId('send-message-confirm-submit'));
    await waitFor(() => expect(sendMock).toHaveBeenCalledTimes(1));
    expect(lastBody().confirmedCount).toBe(101);
  });

  it('moves to the confirm step on 409 confirmation_required and resends with confirmedCount', async () => {
    sendMock
      .mockResolvedValueOnce(json({ error: 'confirmation_required', deviceCount: 250 }, 409))
      .mockResolvedValueOnce(json(okResponse(250)));
    render(<SendMessageDialog open onClose={() => {}} targets={{ siteIds: ['00000000-0000-4000-8000-0000000000aa'] }} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    await screen.findByTestId('send-message-confirm');
    expect(screen.getByTestId('send-message-confirm-count').textContent).toContain('250');
    const firstId = lastBody().messageId;

    await userEvent.click(screen.getByTestId('send-message-confirm-submit'));
    await waitFor(() => expect(sendMock).toHaveBeenCalledTimes(2));
    expect(lastBody().confirmedCount).toBe(250);
    expect(lastBody().messageId).toBe(firstId);
  });

  it('reuses the same messageId when the user retries after a failure', async () => {
    sendMock
      .mockResolvedValueOnce(json({ error: 'boom' }, 500))
      .mockResolvedValueOnce(json(okResponse()));
    const ds = devices(1);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: [ds[0]!.id] }} devices={ds} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    await waitFor(() => expect(sendMock).toHaveBeenCalledTimes(1));
    const first = lastBody().messageId;
    await waitFor(() => expect(screen.getByTestId('send-message-submit')).not.toBeDisabled());
    await userEvent.click(screen.getByTestId('send-message-submit'));
    await waitFor(() => expect(sendMock).toHaveBeenCalledTimes(2));
    expect(lastBody().messageId).toBe(first);
  });

  it('shows unsupported in the capability column for an old agent version', () => {
    const ds = devices(1, '0.100.0');
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: [ds[0]!.id] }} devices={ds} />);
    expect(screen.getByTestId(`send-message-capability-${ds[0]!.id}`).getAttribute('data-capability')).toBe('unsupported');
  });

  it('explains a 403 feature_disabled response', async () => {
    sendMock.mockResolvedValue(json({ error: 'feature_disabled' }, 403));
    const ds = devices(1);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: [ds[0]!.id] }} devices={ds} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    const el = await screen.findByTestId('send-message-error');
    expect(el.textContent).toContain('Endpoint messaging is not enabled for this organization');
  });

  it('labels per-device failures in the result list', async () => {
    sendMock.mockResolvedValue(
      json({
        batchId: 'b',
        deviceCount: 2,
        results: [
          { deviceId: 'd1', orgId: 'o', status: 'queued', commandId: 'c' },
          { deviceId: 'd2', orgId: 'o', status: 'failed', errorCode: 'agent_unsupported' },
        ],
      }),
    );
    const ds = devices(2);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    const row = await screen.findByTestId('send-message-result-d2');
    expect(row.getAttribute('data-error-code')).toBe('agent_unsupported');
    expect(row.textContent).toContain('agent');
    fireEvent.click(screen.getByTestId('send-message-close'));
  });

  it('explains a device whose organization or partner is not active in the result list', async () => {
    sendMock.mockResolvedValue(
      json({
        batchId: 'b',
        deviceCount: 2,
        results: [
          { deviceId: 'd1', orgId: 'o', status: 'queued', commandId: 'c' },
          { deviceId: 'd2', orgId: 'o', status: 'failed', errorCode: 'TENANT_INACTIVE' },
        ],
      }),
    );
    const ds = devices(2);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: ds.map((d) => d.id) }} devices={ds} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    const row = await screen.findByTestId('send-message-result-d2');
    expect(row.getAttribute('data-error-code')).toBe('TENANT_INACTIVE');
    expect(row.textContent).toContain('organization or partner is not active');
    expect(row.textContent).not.toContain('Try again');
    fireEvent.click(screen.getByTestId('send-message-close'));
  });

  it.each([
    ['in_progress', 409, 'already being sent'],
    ['unavailable', 503, 'temporarily unavailable'],
    ['no_devices_resolved', 400, 'No devices matched'],
    ['idempotency_conflict', 409, 'already used for a different message'],
  ])('shows a specific localized message for the %s error code', async (code, status, text) => {
    sendMock.mockResolvedValue(json({ error: code }, status));
    const ds = devices(1);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: [ds[0]!.id] }} devices={ds} />);
    await compose();
    await userEvent.click(screen.getByTestId('send-message-submit'));
    const el = await screen.findByTestId('send-message-error');
    expect(el.textContent).toContain(text);
  });

  it('renders content issues as localized messages, never the validator\'s raw English', async () => {
    const ds = devices(1);
    render(<SendMessageDialog open onClose={() => {}} targets={{ deviceIds: [ds[0]!.id] }} devices={ds} />);
    fireEvent.change(screen.getByTestId('send-message-title'), { target: { value: '<b>x</b>' } });
    fireEvent.change(screen.getByTestId('send-message-body'), { target: { value: '![i](https://a.example/i.png) <b>y</b> [z](http://a.example)' } });
    const list = screen.getByTestId('send-message-issues');
    expect(list.textContent).not.toMatch(/is not allowed$|must use https$|body:|title:/m);
    expect(list.textContent).toContain('Images are not allowed in the message body.');
    expect(list.textContent).toContain('HTML is not allowed in the message body.');
    expect(list.textContent).toContain('Links in the message body must use https.');
    expect(list.textContent).toContain('HTML is not allowed in the title.');
  });
});

describe('SendMessageDialog closing', () => {
  const ways: Array<[string, () => void]> = [
    ['Cancel', () => fireEvent.click(screen.getByTestId('send-message-cancel'))],
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('send-message-title'), { key: 'Escape' })],
    ['a click beside the window', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
  ];
  const open = () => {
    const onClose = vi.fn();
    render(<SendMessageDialog open onClose={onClose} targets={{ deviceIds: ['d1'] }} />);
    return onClose;
  };

  beforeEach(() => {
    sendMock.mockReset();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url, init) =>
      url === '/endpoint-messages/availability' ? json({ available: true }) : sendMock(url, init));
    window.history.replaceState(null, '', '/devices');
  });

  it.each(ways)('%s asks before the text is lost, and No keeps it', async (_way, close) => {
    const onClose = open();
    fireEvent.change(screen.getByTestId('send-message-body'), { target: { value: 'Please save' } });
    close();
    const question = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('send-message-body')).toHaveValue('Please save');
    close();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(ways)('%s closes at once when nothing was typed', (_way, close) => {
    const onClose = open();
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays while the message is being sent', async () => {
    sendMock.mockImplementation(() => new Promise<Response>(() => {}));
    const onClose = open();
    await compose('Hi', 'Text');
    await userEvent.click(screen.getByTestId('send-message-submit'));
    fireEvent.keyDown(screen.getByTestId('send-message-title'), { key: 'Escape' });
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a sent message leads to the history, and the window closes without a question', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'endpoint_messages', action: 'read' }] } as never });
    sendMock.mockResolvedValue(json(okResponse()));
    const onClose = open();
    await compose('Hi', 'Text');
    await userEvent.click(screen.getByTestId('send-message-submit'));
    expect(await screen.findByRole('link', { name: 'Open message history' })).toHaveAttribute('href', '/endpoint-messages');
    fireEvent.keyDown(screen.getByTestId('send-message-result'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('offers no history to somebody who may not read it', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'endpoint_messages', action: 'send' }] } as never });
    sendMock.mockResolvedValue(json(okResponse()));
    open();
    await compose('Hi', 'Text');
    await userEvent.click(screen.getByTestId('send-message-submit'));
    await screen.findByTestId('send-message-result');
    expect(screen.queryByTestId('send-message-history')).toBeNull();
  });
});
