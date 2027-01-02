import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BareMetalRecoveryPanel from './BareMetalRecoveryPanel';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<object>()), showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

const answer = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: String(status), json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const NOW = new Date('2026-03-28T12:00:00Z');
const PAST = '2026-03-28T10:15:00Z';
const LATER = '2026-03-28T12:10:00Z';

type Recovery = Record<string, unknown> & { id: string };
const recovery = (over: Record<string, unknown> = {}): Recovery => ({
  id: 'rec-old', deviceId: 'device-1', snapshotId: 'snap-1', identity: 'original', status: 'created', overdue: false,
  codeExpiresAt: PAST, codeUsedAt: null, recoveryTokenId: null, executingDeviceId: null, drExecutionId: null, failureReason: null, ...over,
});
const snapshots = [1, 2].map((n) => ({
  id: `snap-${n}`, deviceId: `device-${n}`, deviceName: `SRV0${n}`, label: 'Nightly', createdAt: `2026-03-2${n}T08:00:00Z`,
}));

/** What the server holds and answers. */
let list: Recovery[];
let store: Map<string, Recovery>;
let onCancel: (id: string) => Response | Promise<Response>;
let onCreate: () => Response | Promise<Response>;
let onRead: (id: string) => Response | Promise<Response>;

async function flush() {
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
}
const cancels = () => fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/cancel') && init?.method === 'POST');
const show = async (...recoveries: Recovery[]) => {
  list = recoveries;
  store = new Map([...store, ...recoveries.map((r) => [r.id, r] as const)]);
  const view = render(<BareMetalRecoveryPanel orgId="org-1" />);
  await flush();
  return view;
};
const ask = async () => {
  fireEvent.click(screen.getByTestId('bare-metal-recovery-cancel'));
  await flush();
  return screen.getByTestId('bare-metal-recovery-cancel-dialog');
};
const confirm = async () => {
  fireEvent.click(screen.getByTestId('bare-metal-recovery-cancel-confirm'));
  await flush();
};
const create = async () => {
  fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: 'snap-1' } });
  fireEvent.click(screen.getByText('Create recovery code'));
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  fetchMock.mockReset();
  toastMock.mockReset();
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: '*', action: '*' }] } as never });
  store = new Map();
  onRead = (id) => (store.has(id) ? answer(store.get(id)) : answer({ error: 'not_found' }, 404));
  onCancel = (id) => {
    const ended = { ...store.get(id)!, status: 'failed', failureReason: 'cancelled' };
    store.set(id, ended);
    return answer(ended);
  };
  onCreate = () => answer({ error: 'recovery_in_progress', recoveryId: 'rec-old', status: 'created' }, 409);
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/backup/snapshots?')) return answer({ data: snapshots });
    const id = /recoveries\/([^?/]+)/.exec(url)?.[1];
    if (init?.method === 'POST') return id ? onCancel(id) : onCreate();
    return id ? onRead(id) : answer({ data: list });
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('a recovery code that nobody used and that ran out (V1)', () => {
  it('says that it blocks a new one, and ends it after a question that names what ends and what stays', async () => {
    await show(recovery());
    expect(screen.getByTestId('bare-metal-recovery-ran-out')).toHaveTextContent(/ran out .*nobody used it.*no new recovery/i);
    // As the time of its snapshot (SB20).
    expect(screen.getByTestId('bare-metal-recovery-ran-out')).toHaveTextContent(/ran out on Mar 28, 2026, \d{2}:15:00 [AP]M/);

    const dialog = await ask();
    expect(dialog).toHaveTextContent('SRV01');
    expect(dialog).toHaveTextContent(/Mar 21, 2026/);
    expect(dialog).toHaveTextContent(/code never works again/);
    expect(dialog).toHaveTextContent(/backup and the device stay as they are/);
    expect(cancels()).toHaveLength(0);

    await confirm();
    expect(cancels()).toHaveLength(1);
    expect(String(cancels()[0]![0])).toBe('/backup/bmr/recoveries/rec-old/cancel?orgId=org-1');
    expect(JSON.parse(String(cancels()[0]![1]?.body))).toEqual({ onlyIfNotBegun: true });
    expect(screen.queryByTestId('bare-metal-recovery-cancel-dialog')).toBeNull();
    expect(screen.queryByTestId('bare-metal-recovery-ran-out')).toBeNull();
    expect(screen.getByTestId('bare-metal-recovery-cancelled')).toHaveTextContent('Recovery cancelled');
    expect(screen.queryByText('cancelled')).toBeNull();
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    // The button that had the focus is gone: the form for the next code has it.
    expect(screen.getByLabelText('Snapshot')).toHaveFocus();
  });

  it.each([
    ['was used', { codeUsedAt: PAST }],
    ['belongs to a run on a rebuild host', { executingDeviceId: 'host-1' }],
    ['belongs to a run with a token', { recoveryTokenId: 'token-1' }],
    ['belongs to a run of a recovery plan', { drExecutionId: 'run-1' }],
    ['is being restored', { status: 'restoring' }],
  ])('offers no end for a recovery whose code %s', async (_name, over) => {
    await show(recovery(over));
    expect(screen.queryByTestId('bare-metal-recovery-ran-out')).toBeNull();
    expect(screen.queryByTestId('bare-metal-recovery-code-open')).toBeNull();
    expect(screen.queryByTestId('bare-metal-recovery-cancel')).toBeNull();
    const startedBy = screen.queryByTestId('bare-metal-recovery-started-by')?.textContent ?? null;
    if ('drExecutionId' in over) expect(startedBy).toMatch(/run of a recovery plan/);
    else if ('executingDeviceId' in over) expect(startedBy).toMatch(/rebuild host/);
    else expect(startedBy).toBeNull();
  });

  it('says until when an unused code is valid, and offers the end once that time has passed', async () => {
    await show(recovery({ codeExpiresAt: LATER }));
    expect(screen.getByTestId('bare-metal-recovery-code-open')).toHaveTextContent(/valid until .*this recovery can be cancelled here/i);
    expect(screen.queryByTestId('bare-metal-recovery-cancel')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(11 * 60_000); });
    expect(screen.queryByTestId('bare-metal-recovery-code-open')).toBeNull();
    expect(screen.getByTestId('bare-metal-recovery-cancel')).toBeTruthy();
  });

  it('shows the recovery that blocks a new code, also when it is not the last one, and the code is made after its end', async () => {
    store.set('rec-old', recovery());
    await show(recovery({ id: 'rec-2', deviceId: 'device-2', snapshotId: 'snap-2', status: 'checked_in' }));
    expect(screen.getByTestId('bare-metal-recovery-subject')).toHaveTextContent('SRV02');
    await create();
    expect(screen.getByTestId('bare-metal-recovery-create-error')).toHaveTextContent(/has not ended.*shown below/);
    expect(screen.getByTestId('bare-metal-recovery-create-error')).not.toHaveTextContent('recovery_in_progress');
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'recovery_in_progress' }));
    expect(screen.getByTestId('bare-metal-recovery-subject')).toHaveTextContent('SRV01');

    await ask();
    await confirm();
    expect(screen.queryByTestId('bare-metal-recovery-create-error')).toBeNull();
    // What was chosen stays, so one press makes the code.
    expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-1');
    onCreate = () => answer({ ...recovery({ id: 'rec-new', codeExpiresAt: LATER }), code: 'ABC-DEF-GHJ' }, 201);
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();
    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
  });

  it('no longer says that a recovery stands in the way once that one has ended by itself', async () => {
    store.set('rec-old', recovery({ status: 'restoring', codeUsedAt: PAST }));
    await show(recovery({ id: 'rec-2', deviceId: 'device-2', snapshotId: 'snap-2', status: 'checked_in' }));
    await create();
    expect(screen.getByTestId('bare-metal-recovery-create-error')).toHaveTextContent(/has not ended.*shown below/);
    store.set('rec-old', recovery({ status: 'completed', codeUsedAt: PAST }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.queryByTestId('bare-metal-recovery-create-error')).toBeNull();
  });

  it.each([
    ['cannot be read', 'rec-gone', /has not ended.*could not be read.*again/],
    ['ended before it could be named', null, /has just ended.*again/],
  ])('says so when the recovery that blocks a new code %s', async (_name, recoveryId, words) => {
    onCreate = () => answer({ error: 'recovery_in_progress', recoveryId, status: null }, 409);
    await show();
    await create();
    expect(screen.getByTestId('bare-metal-recovery-create-error')).toHaveTextContent(words);
    expect(screen.queryByTestId('bare-metal-recovery-subject')).toBeNull();
  });

  it('ends nothing when the code was used after all: the recovery is read again first', async () => {
    await show(recovery());
    await ask();
    store.set('rec-old', recovery({ status: 'media_booted', codeUsedAt: PAST }));
    await confirm();
    expect(cancels()).toHaveLength(0);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/changed meanwhile/) }));
    expect(screen.queryByTestId('bare-metal-recovery-cancel')).toBeNull();
  });

  it('ends nothing when the recovery cannot be read', async () => {
    await show(recovery());
    await ask();
    onRead = () => answer({ error: 'x' }, 500);
    await confirm();
    expect(cancels()).toHaveLength(0);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.getByTestId('bare-metal-recovery-cancel')).toBeTruthy();
  });

  it('sends one request for a second press, and the question waits for the answer', async () => {
    let settle!: () => void;
    const end = onCancel;
    onCancel = (id) => new Promise((resolve) => { settle = () => resolve(end(id)); });
    await show(recovery());
    const dialog = await ask();
    const button = screen.getByTestId('bare-metal-recovery-cancel-confirm');
    fireEvent.click(button);
    fireEvent.click(button);
    await flush();
    expect(cancels()).toHaveLength(1);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByTestId('bare-metal-recovery-cancel-dialog')).toBeTruthy();
    settle();
    await flush();
    expect(screen.getByTestId('bare-metal-recovery-cancelled')).toBeTruthy();
  });

  it('says so when the server refuses, and the recovery stays', async () => {
    onCancel = () => answer({ error: 'No access to this site' }, 403);
    await show(recovery());
    await ask();
    await confirm();
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'No access to this site' }));
    expect(screen.getByTestId('bare-metal-recovery-cancel')).toBeTruthy();
  });

  it('shows the real end when somebody else ended it first', async () => {
    onCancel = (id) => {
      store.set(id, recovery({ status: 'failed', failureReason: 'cancelled' }));
      return answer({ error: 'invalid_state', status: 'failed' }, 409);
    };
    await show(recovery());
    await ask();
    await confirm();
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'invalid_state' }));
    expect(screen.getByTestId('bare-metal-recovery-cancelled')).toBeTruthy();
  });

  it.each([
    ['ran', true],
    ['did not run', false],
  ])('reads the recovery again when no answer came and the request %s', async (_name, ran) => {
    const end = onCancel;
    onCancel = (id) => { if (ran) end(id); throw new TypeError('Failed to fetch'); };
    await show(recovery());
    await ask();
    await confirm();
    if (ran) expect(screen.getByTestId('bare-metal-recovery-cancelled')).toBeTruthy();
    else expect(screen.getByTestId('bare-metal-recovery-cancel')).toBeTruthy();
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: ran ? 'success' : 'error' }));
  });

  it('tells a person who may not write backups why there is no button', async () => {
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'backup', action: 'read' }] } as never });
    await show(recovery());
    expect(screen.queryByTestId('bare-metal-recovery-cancel')).toBeNull();
    expect(within(screen.getByTestId('bare-metal-recovery-ran-out')).getByText(/role does not allow/)).toBeTruthy();
  });

  it('promises no cancel of a valid code to a person who may not write backups', async () => {
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'backup', action: 'read' }] } as never });
    await show(recovery({ codeExpiresAt: LATER }));
    expect(screen.getByTestId('bare-metal-recovery-code-open')).not.toHaveTextContent(/cancel/);
  });

  /** The server makes a code, and keeps what it says about it. */
  const makes = (over: Record<string, unknown> = {}) => {
    onCreate = () => {
      const made = recovery({ id: 'rec-new', codeExpiresAt: LATER, ...over });
      store.set('rec-new', made);
      return answer({ ...made, code: 'ABC-DEF-GHJ' }, 201);
    };
  };
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const codeIsGone = () => {
    expect(screen.queryByTestId('bare-metal-recovery-code')).toBeNull();
    expect(screen.queryByText(/Enter this code when prompted/)).toBeNull();
    expect(screen.queryByText(/Write the code down/)).toBeNull();
  };

  it('takes the code off the screen when it runs out, and the form has the focus the closed button had (SB11)', async () => {
    makes();
    await show();
    await create();
    await wait(9 * 60_000);
    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
    screen.getByTestId('bare-metal-recovery-next').focus();
    await wait(2 * 60_000);
    codeIsGone();
    expect(screen.getByTestId('bare-metal-recovery-ran-out')).toBeTruthy();
    expect(screen.getByLabelText('Snapshot')).toHaveFocus();
    await ask();
    await confirm();
    // What was chosen stays, so one press makes the next code.
    expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-1');
    expect(screen.getByLabelText('Snapshot')).toHaveFocus();
  });

  it('takes the code away in time also when the recovery cannot be read, and leaves the focus where it is (SB11)', async () => {
    makes();
    await show();
    await create();
    onRead = () => answer({ error: 'x' }, 500);
    await wait(11 * 60_000);
    codeIsGone();
    expect(screen.getByTestId('bare-metal-recovery-ran-out')).toBeTruthy();
    expect(screen.getByLabelText('Snapshot')).not.toHaveFocus();
  });

  it('keeps a new code on screen when the clock of the browser is ahead: it is shown only once (SB11)', async () => {
    makes({ codeExpiresAt: PAST });
    await show();
    await create();
    await wait(11_000);
    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
  });

  it.each([
    ['ahead', -10],
    ['behind', 10],
  ])('counts the 15 minutes of a new code from its arrival when the clock of the browser is %s (SB11)', async (_, minutes) => {
    const made = Date.now() + minutes * 60_000;
    makes({ createdAt: new Date(made).toISOString(), codeExpiresAt: new Date(made + 15 * 60_000).toISOString() });
    await show();
    await create();
    await wait(14 * 60_000);
    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
    await wait(90_000);
    codeIsGone();
  });

  it('tells a screen reader that the code ran out (SB11)', async () => {
    await show(recovery({ codeExpiresAt: new Date(Date.now() + 60_000).toISOString() }));
    // There before its text, or a screen reader may miss it.
    const region = screen.getByTestId('bare-metal-recovery-code-status');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    await wait(90_000);
    expect(screen.getByTestId('bare-metal-recovery-ran-out')).toBeInTheDocument();
    expect(region).toBeInTheDocument();
    expect(region).toHaveTextContent(/ran out|expired/i);
  });
});
